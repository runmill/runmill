import type { BatchId, RunId } from "../id";
import { EngineError } from "../errors";
import { hashStepId } from "../hash";
import { retryDOCall } from "../retry-call";
import { indexDOName } from "../do/naming";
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
}

export interface IndexConfig {
  shards?: number;
  bucketMs?: number;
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
