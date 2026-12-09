import type { BatchId, RunId } from "../id";
import { EngineError } from "../errors";
import { hashStepId } from "../hash";
import { retryDOCall } from "../retry-call";
import { indexDOName, liveDirDOName } from "../do/naming";
import type { RunStatus } from "../do/model";

/**
 * Run status queries use sharded index Durable Objects. Each object is keyed
 * by environment, time bucket, and a shard derived from the run id. Run
 * objects write the rows, and queries merge results from every matching
 * bucket and shard. This path does not use D1.
 */

export const DEFAULT_INDEX_SHARDS = 4;
export const DEFAULT_INDEX_BUCKET_MS = 3_600_000; // 1h buckets

/** Maximum number of index objects queried by one request. */
const MAX_QUERY_TARGETS = 1_024;

export interface IndexRow {
  runId: RunId;
  taskId: string;
  status: RunStatus;
  queue?: string;
  errorName?: string;
  createdAt: number;
  updatedAt: number;
  /**
   * First replay pass. Absent for a run that never executed and for rows an
   * engine older than storage v10 wrote.
   */
  startedAt?: number;
  /**
   * First terminal status. Absent while the run is still live and for rows an
   * engine older than storage v10 wrote.
   */
  finishedAt?: number;
  /**
   * Run that triggered this one. Absent for a root run and for rows an engine
   * older than storage v11 wrote.
   */
  parentRunId?: RunId;
  /** Fairness lane the run dispatched through, when the trigger set one. */
  concurrencyKey?: string;
  /**
   * Schedule that produced this run, by schedule id. Absent for every run a
   * schedule tick did not create.
   */
  scheduleKey?: string;
  /**
   * Tags the run was triggered with. Absent for an untagged run and for rows
   * an engine older than storage v12 wrote.
   */
  tags?: string[];
  /**
   * Task body attempts the run has opened, counting one in flight. Absent for
   * rows an engine older than storage v12 wrote.
   */
  attempts?: number;
  /**
   * Batch trigger that started this run. Absent for a run no batch started and
   * for rows an engine older than storage v14 wrote.
   */
  batchKey?: BatchId;
  /**
   * True once a replay pass recorded drift: the task's code changed shape
   * under the run. Absent for a run with no drift and for rows an engine
   * older than storage v23 wrote.
   */
  drifted?: boolean;
  /**
   * Code version the run's most recent pass ran on: the Worker version id, or
   * the app's deployment id for a task an app serves. Absent when that pass
   * reported none and for rows an engine older than storage v23 wrote.
   */
  codeVersion?: string;
  /**
   * Tag of that version, when the Worker deploy set one with `--tag`. Absent
   * for an untagged version, an app deployment, and rows an engine older
   * than storage v24 wrote.
   */
  codeTag?: string;
  /**
   * When the run's current wait resumes, in the run's clock: a sleep's wake
   * time, a token wait's timeout, or the end of a retry backoff. Absent for a
   * run that is not waiting, a token wait with no timeout, and rows an engine
   * older than storage v24 wrote.
   */
  resumeAt?: number;
}

export interface IndexConfig {
  shards?: number;
  bucketMs?: number;
  /**
   * How far back the live-run directory looks, once, for runs whose index row
   * was written before the directory existed. Those rows sit in index objects
   * that never announced themselves, so the first pre-deploy check of an
   * environment sweeps this window to find them. Defaults to 30 days. Runs
   * that have not changed for longer than this are found the next time they
   * wake.
   */
  liveBackfillMs?: number;
}

export interface RunsQuery {
  env: string;
  /** Inclusive `updated_at` window in epoch milliseconds. */
  since: number;
  until: number;
  status?: RunStatus;
  taskId?: string;
  /**
   * Keep only runs no other run triggered. Rows an engine older than storage
   * v11 wrote carry no parentage and never match.
   */
  rootOnly?: boolean;
  /** Exact fairness lane. */
  concurrencyKey?: string;
  /** Exact schedule id that produced the run. */
  scheduleKey?: string;
  /**
   * Exact batch the run belongs to. Rows an engine older than storage v14
   * wrote carry no batch and never match.
   */
  batchKey?: BatchId;
  /**
   * Keep only runs a pass recorded drift on. Rows an engine older than storage
   * v23 wrote never match.
   */
  drifted?: boolean;
  /**
   * Exact code version of the run's most recent pass. Rows an engine older
   * than storage v23 wrote never match.
   */
  codeVersion?: string;
  limit?: number;
}

export function shardOf(runId: RunId, shards: number): number {
  return parseInt(hashStepId(runId), 16) % shards;
}

/** One index Durable Object: a time bucket crossed with a run-id shard. */
export interface IndexTarget {
  bucket: number;
  shard: number;
}

/**
 * Every index object a time window touches. Reads fan out to all of them, so
 * the count is capped and a caller with a wider window is told to narrow it
 * instead of issuing an unbounded number of sub-requests.
 */
export function indexTargets(
  since: number,
  until: number,
  shards: number,
  bucketMs: number
): IndexTarget[] {
  if (until < since) return [];
  const firstBucket = Math.floor(since / bucketMs);
  const lastBucket = Math.floor(until / bucketMs);
  const targetCount = (lastBucket - firstBucket + 1) * shards;
  if (targetCount > MAX_QUERY_TARGETS) {
    throw new EngineError(
      `runs query spans ${targetCount} index shards, above the maximum of ${MAX_QUERY_TARGETS}. Narrow the time window.`
    );
  }
  const targets: IndexTarget[] = [];
  for (let bucket = firstBucket; bucket <= lastBucket; bucket++) {
    for (let shard = 0; shard < shards; shard++) targets.push({ bucket, shard });
  }
  return targets;
}

interface IndexQueryStub {
  indexQuery(args: {
    env: string;
    key: string;
    since: number;
    until: number;
    status?: RunStatus;
    taskId?: string;
    rootOnly?: boolean;
    concurrencyKey?: string;
    scheduleKey?: string;
    batchKey?: BatchId;
    drifted?: boolean;
    codeVersion?: string;
    limit: number;
  }): Promise<IndexRow[]>;
}

/**
 * Query every bucket and shard touched by the time window. Results are sorted
 * by `updatedAt`, deduplicated by run id, and trimmed to the requested limit.
 * The runs API and dashboard list views call this function from the Worker.
 */
export async function queryRuns(
  ns: DurableObjectNamespace,
  query: RunsQuery,
  config: IndexConfig = {}
): Promise<IndexRow[]> {
  const shards = config.shards ?? DEFAULT_INDEX_SHARDS;
  const bucketMs = config.bucketMs ?? DEFAULT_INDEX_BUCKET_MS;
  const limit = query.limit ?? 100;
  if (query.until < query.since) return [];

  const targets = indexTargets(query.since, query.until, shards, bucketMs);

  const results = await Promise.all(
    targets.map(({ bucket, shard }) =>
      retryDOCall(() => {
        const stub = ns.get(
          ns.idFromName(indexDOName(query.env, bucket, shard))
        ) as unknown as IndexQueryStub;
        return stub.indexQuery({
          env: query.env,
          key: `${bucket}:${shard}`,
          since: query.since,
          until: query.until,
          status: query.status,
          taskId: query.taskId,
          rootOnly: query.rootOnly,
          concurrencyKey: query.concurrencyKey,
          scheduleKey: query.scheduleKey,
          batchKey: query.batchKey,
          drifted: query.drifted,
          codeVersion: query.codeVersion,
          limit,
        });
      })
    )
  );

  const merged = results.flat();
  merged.sort((a, b) => b.updatedAt - a.updatedAt);
  const seen = new Set<string>();
  const out: IndexRow[] = [];
  for (const row of merged) {
    if (seen.has(row.runId)) continue;
    seen.add(row.runId);
    out.push(row);
    if (out.length >= limit) break;
  }
  return out;
}

/** The statuses of a run that has not settled. Terminal rows are never live. */
export const LIVE_STATUSES = ["running", "waiting", "pending-version"] as const;

/**
 * One group of live rows in one index object: the runs of one task that share
 * a status, a code version, a drift marker, and whether they ever opened a
 * pass. An index object answers with a handful of these however many runs it
 * holds, which is what keeps a pre-deploy check cheap.
 */
export interface LiveRunGroup {
  taskId: string;
  status: (typeof LIVE_STATUSES)[number];
  /**
   * True when the runs opened at least one replay pass, so they have recorded
   * progress a changed task body could contradict.
   */
  started: boolean;
  /** Code version of the runs' most recent pass. Absent when unknown. */
  codeVersion?: string;
  drifted: boolean;
  runs: number;
  /** Latest recorded resume time among the group's runs. */
  lastResumeAt?: number;
  /** Waiting runs whose resume time the index does not hold. */
  openWaits: number;
  /** Oldest `updatedAt` in the group. */
  oldestUpdatedAt: number;
}

/** What the live-run directory knows about its own coverage. */
export interface LiveDirectoryState {
  targets: IndexTarget[];
  /**
   * True once the one-time sweep for runs indexed before the directory
   * existed has finished. Until then a run that parked earlier and has not
   * changed since may be missing from the targets.
   */
  complete: boolean;
  /** How far back the directory has looked, as an epoch time. */
  since: number;
}

/** One task's runs in flight, as the pre-deploy check reports them. */
export interface PreflightTask {
  taskId: string;
  /**
   * Runs that opened at least one pass and have not settled. These hold
   * recorded steps a changed task body replays against.
   */
  inFlight: number;
  running: number;
  waiting: number;
  pendingVersion: number;
  /** Runs in flight that already recorded replay drift. */
  drifted: number;
  /**
   * Runs in flight by the code version of their most recent pass, most runs
   * first. `version` is absent for runs whose passes reported no version.
   */
  versions: Array<{ version?: string; runs: number; drifted: number }>;
  /**
   * Latest time a timed wait among the runs in flight resumes, in epoch
   * milliseconds. Absent when none of them has a known resume time.
   */
  lastResumeAt?: number;
  /**
   * Waiting runs whose resume time the index cannot say: a token wait with no
   * timeout, or a run whose index row predates storage v24.
   */
  openWaits: number;
  /** When the longest-unchanged run in flight last changed. */
  oldestUpdatedAt?: number;
  /**
   * Live runs that never opened a pass: dispatched and parked as
   * pending-version before running anything. They have nothing recorded, so
   * no change to the task body can break them, and they are not counted in
   * `inFlight`. Runs still queued have no index row at all and appear nowhere.
   */
  notStarted: number;
}

export interface PreflightReport {
  env: string;
  checkedAt: number;
  /** Tasks with at least one live run, most runs in flight first. */
  tasks: PreflightTask[];
  totals: { inFlight: number; drifted: number; notStarted: number };
  /** Index objects the check read, not counting the directory itself. */
  objects: number;
  coverage: { complete: boolean; since: number };
}

interface LiveDirectoryStub {
  liveIndexTargets(args: { env: string }): Promise<LiveDirectoryState>;
}

interface IndexLiveStub {
  indexLive(args: { env: string; key: string; taskIds?: string[] }): Promise<LiveRunGroup[]>;
}

/** Index objects one pre-deploy check reads at a time. */
const PREFLIGHT_CONCURRENCY = 32;

/**
 * Count the runs in flight per task, for a check before a deploy changes a
 * task's body. The live-run directory names the index objects that hold a run
 * that has not settled, so the check reads those and nothing else: one call
 * to the directory, then one per listed index object, each answering with a
 * few grouped rows. It never opens a run object.
 */
export async function preflightRuns(
  ns: DurableObjectNamespace,
  query: { env: string; taskIds?: string[] }
): Promise<PreflightReport> {
  const checkedAt = Date.now();
  const directory = await retryDOCall(() => {
    const stub = ns.get(ns.idFromName(liveDirDOName(query.env))) as unknown as LiveDirectoryStub;
    return stub.liveIndexTargets({ env: query.env });
  });
  const targets = directory.targets;
  if (targets.length > MAX_QUERY_TARGETS) {
    throw new EngineError(
      `${targets.length} index shards hold runs in flight, above the maximum of ${MAX_QUERY_TARGETS} one check reads`
    );
  }
  const taskIds = query.taskIds && query.taskIds.length > 0 ? query.taskIds : undefined;
  const groups: LiveRunGroup[] = [];
  for (let i = 0; i < targets.length; i += PREFLIGHT_CONCURRENCY) {
    const wave = await Promise.all(
      targets.slice(i, i + PREFLIGHT_CONCURRENCY).map(({ bucket, shard }) =>
        retryDOCall(() => {
          const stub = ns.get(
            ns.idFromName(indexDOName(query.env, bucket, shard))
          ) as unknown as IndexLiveStub;
          return stub.indexLive({ env: query.env, key: `${bucket}:${shard}`, taskIds });
        })
      )
    );
    for (const slice of wave) groups.push(...slice);
  }
  const tasks = summarizeLiveGroups(groups);
  return {
    env: query.env,
    checkedAt,
    tasks,
    totals: {
      inFlight: tasks.reduce((n, t) => n + t.inFlight, 0),
      drifted: tasks.reduce((n, t) => n + t.drifted, 0),
      notStarted: tasks.reduce((n, t) => n + t.notStarted, 0),
    },
    objects: targets.length,
    coverage: { complete: directory.complete, since: directory.since },
  };
}

/** Fold grouped live rows from every index object into one entry per task. */
export function summarizeLiveGroups(groups: LiveRunGroup[]): PreflightTask[] {
  const byTask = new Map<string, PreflightTask & { byVersion: Map<string, { runs: number; drifted: number }> }>();
  for (const g of groups) {
    let task = byTask.get(g.taskId);
    if (!task) {
      task = {
        taskId: g.taskId,
        inFlight: 0,
        running: 0,
        waiting: 0,
        pendingVersion: 0,
        drifted: 0,
        versions: [],
        openWaits: 0,
        notStarted: 0,
        byVersion: new Map(),
      };
      byTask.set(g.taskId, task);
    }
    if (!g.started) {
      task.notStarted += g.runs;
      continue;
    }
    task.inFlight += g.runs;
    if (g.status === "running") task.running += g.runs;
    else if (g.status === "waiting") task.waiting += g.runs;
    else task.pendingVersion += g.runs;
    if (g.drifted) task.drifted += g.runs;
    task.openWaits += g.openWaits;
    if (g.lastResumeAt !== undefined) {
      task.lastResumeAt = Math.max(task.lastResumeAt ?? g.lastResumeAt, g.lastResumeAt);
    }
    task.oldestUpdatedAt = Math.min(task.oldestUpdatedAt ?? g.oldestUpdatedAt, g.oldestUpdatedAt);
    // The empty string never names a real version, so it keys the unknown one.
    const key = g.codeVersion ?? "";
    const entry = task.byVersion.get(key) ?? { runs: 0, drifted: 0 };
    entry.runs += g.runs;
    if (g.drifted) entry.drifted += g.runs;
    task.byVersion.set(key, entry);
  }
  const out: PreflightTask[] = [];
  for (const { byVersion, ...task } of byTask.values()) {
    task.versions = [...byVersion.entries()]
      .map(([version, v]): PreflightTask["versions"][number] =>
        version === "" ? { runs: v.runs, drifted: v.drifted } : { version, ...v }
      )
      .sort((a, b) => b.runs - a.runs || (a.version ?? "").localeCompare(b.version ?? ""));
    out.push(task);
  }
  return out.sort((a, b) => b.inFlight - a.inFlight || a.taskId.localeCompare(b.taskId));
}
