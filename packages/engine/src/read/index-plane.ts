import type { BatchId, RunId } from "../id";
import { EngineError, IndexWindowTooWideError } from "../errors";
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

/**
 * Maximum number of index objects queried by one request.
 *
 * Every index object read is a Durable Object call, and every Durable Object
 * call is a subrequest of the Workers invocation making it. The Workers Free
 * plan allows 1,000 subrequests to Cloudflare's own services per invocation;
 * the Paid plan allows 10,000 by default, and `limits.subrequests` in the
 * Wrangler configuration can lower that. 1,000 is the lowest of these that a
 * listing can depend on, and a listing does not get all of it: each target
 * goes through `retryDOCall`, whose retries are new subrequests, and the
 * request that lists runs makes a few calls of its own (auth, a tag or run
 * read). 800 leaves 200 for those.
 *
 * It is also what the dashboard's longest window needs on the default layout:
 * its 7 day preset with the listing's hour of look-ahead touches 170 hourly
 * buckets on 4 shards, 680 objects. And it is a ceiling, not the usual cost: a
 * listing reads the newest buckets first and stops once they fill the page
 * (see `queryRuns`).
 *
 * An account on the Paid plan has ten times the room, and
 * `index.maxQueryTargets` raises the ceiling for it, up to
 * `MAX_QUERY_TARGETS_LIMIT`: half of the Paid plan's default.
 */
export const MAX_QUERY_TARGETS = 800;
export const MAX_QUERY_TARGETS_LIMIT = 5_000;

function queryTargetsOf(config: IndexConfig): number {
  return config.maxQueryTargets ?? MAX_QUERY_TARGETS;
}

/**
 * The widest window a reader asks for by default: a run listing with no
 * `since` or `until` reads from 24 hours back to an hour ahead. A layout must
 * be able to serve it, so `validateIndexConfig` checks against it.
 */
export const DEFAULT_LIST_WINDOW_MS = 25 * 3_600_000;

/** The most index objects a window of `windowMs` can touch: every bucket it can overlap, on every shard. */
function maxTargets(windowMs: number, shards: number, bucketMs: number): number {
  return (Math.ceil(windowMs / bucketMs) + 1) * shards;
}

/** The longest window that touches at most `ceiling` index objects wherever it falls. */
function maxWindowMs(shards: number, bucketMs: number, ceiling: number): number {
  return (Math.floor(ceiling / shards) - 1) * bucketMs;
}

function describeMs(ms: number): string {
  for (const [unit, size] of [["hours", 3_600_000], ["minutes", 60_000], ["seconds", 1_000]] as const) {
    if (ms >= size && ms % size === 0) return `${ms / size} ${ms === size ? unit.slice(0, -1) : unit}`;
  }
  return `${ms} ms`;
}

/**
 * Reject an index layout the readers cannot serve. Every listing reads one
 * index object per bucket per shard in its window, at most
 * `index.maxQueryTargets` of them, so `index.shards` times the buckets in the
 * default 25 hour window has to fit under that. Called where the layout is
 * read at startup, so a layout that would fail every default listing fails
 * the deploy instead.
 */
export function validateIndexConfig(config: IndexConfig = {}): void {
  const shards = config.shards ?? DEFAULT_INDEX_SHARDS;
  const bucketMs = config.bucketMs ?? DEFAULT_INDEX_BUCKET_MS;
  if (!Number.isInteger(shards) || shards < 1) {
    throw new EngineError(`index.shards must be a whole number of at least 1 (got ${shards})`);
  }
  if (!Number.isInteger(bucketMs) || bucketMs < 1) {
    throw new EngineError(`index.bucketMs must be a whole number of milliseconds of at least 1 (got ${bucketMs})`);
  }
  const ceiling = queryTargetsOf(config);
  if (!Number.isInteger(ceiling) || ceiling < 1 || ceiling > MAX_QUERY_TARGETS_LIMIT) {
    throw new EngineError(
      `index.maxQueryTargets must be a whole number from 1 to ${MAX_QUERY_TARGETS_LIMIT} (got ${ceiling})`
    );
  }
  const targets = maxTargets(DEFAULT_LIST_WINDOW_MS, shards, bucketMs);
  if (targets > ceiling) {
    const shardCeiling = Math.floor(ceiling / (Math.ceil(DEFAULT_LIST_WINDOW_MS / bucketMs) + 1));
    const why =
      config.maxQueryTargets === undefined
        ? `${ceiling}, which leaves room under the 1,000 Durable Object calls every Workers plan allows a request`
        : `${ceiling} (index.maxQueryTargets)`;
    throw new EngineError(
      `index layout of ${shards} shards and buckets of ${describeMs(bucketMs)} cannot serve the default run ` +
        `listing: its 25 hour window can touch ${targets} index objects, and one query reads at most ` +
        `${why}. index.shards × (25 hours ÷ index.bucketMs + 1) must be at most ` +
        `${ceiling}: lower index.shards (at most ${shardCeiling} with buckets of ${describeMs(bucketMs)}), ` +
        `raise index.bucketMs, or on the Workers Paid plan raise index.maxQueryTargets ` +
        `(up to ${MAX_QUERY_TARGETS_LIMIT}).`
    );
  }
}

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
  /**
   * The most index objects one listing may read. Defaults to
   * `MAX_QUERY_TARGETS`, which fits any Workers plan. Raise it only on the
   * Paid plan, and keep it at or under half the account's subrequest limit.
   */
  maxQueryTargets?: number;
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
  /**
   * The last row of the previous page: this page holds the rows after it in
   * listing order. A run whose row moved to a newer bucket while the caller
   * paged can appear on two pages; keep the first.
   */
  after?: RunsCursor;
}

/**
 * A position in a run listing: the last row of the page before. The listing is
 * ordered newest `updatedAt` first; rows that share one are ordered by index
 * shard, then run id from highest. A page asked for `after` a row holds the
 * rows that come after it in that order.
 */
export interface RunsCursor {
  updatedAt: number;
  runId: RunId;
}

/** The most rows one listing returns (`limit`). Read more with `after`. */
export const MAX_LIST_LIMIT = 1_000;

/**
 * How far ahead of now a listing with no explicit end reads, so runs on a
 * virtual clock still show.
 */
export const LIST_LOOKAHEAD_MS = 3_600_000;

/**
 * Rows a listing holds from one wave of index reads, at most: the wave's
 * targets each return up to `limit` rows. With the 1,000-row cap that is a
 * wave of 20 targets; with the default 100 it is the wave cap below.
 */
const WAVE_ROW_BUDGET = 20_000;
/** Index objects read at once, at most. */
const MAX_WAVE_TARGETS = 128;

/**
 * The longest relative window (`since` back from now, with the listing's
 * default end an hour ahead) that a listing on this layout can read, so a
 * caller can offer only windows that will be answered.
 */
export function listWindowMs(config: IndexConfig = {}): number {
  const shards = config.shards ?? DEFAULT_INDEX_SHARDS;
  const bucketMs = config.bucketMs ?? DEFAULT_INDEX_BUCKET_MS;
  return Math.max(0, maxWindowMs(shards, bucketMs, queryTargetsOf(config)) - LIST_LOOKAHEAD_MS);
}

/** Whether `row` comes after `cursor` in listing order (see `RunsCursor`). */
export function afterCursor(row: { updatedAt: number; runId: RunId }, cursor: RunsCursor, shards: number): boolean {
  if (row.updatedAt !== cursor.updatedAt) return row.updatedAt < cursor.updatedAt;
  const rowShard = shardOf(row.runId, shards);
  const cursorShard = shardOf(cursor.runId, shards);
  if (rowShard !== cursorShard) return rowShard > cursorShard;
  return row.runId < cursor.runId;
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
  bucketMs: number,
  ceiling: number = MAX_QUERY_TARGETS
): IndexTarget[] {
  if (until < since) return [];
  const firstBucket = Math.floor(since / bucketMs);
  const lastBucket = Math.floor(until / bucketMs);
  const targetCount = (lastBucket - firstBucket + 1) * shards;
  if (targetCount > ceiling) {
    throw new IndexWindowTooWideError(
      `runs query spans ${targetCount} index objects (${lastBucket - firstBucket + 1} buckets of ` +
        `${describeMs(bucketMs)} on ${shards} shards), above the maximum of ${ceiling}. ` +
        `Narrow the time window (since and until) to at most ${describeMs(maxWindowMs(shards, bucketMs, ceiling))}.`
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
    /** Rows below this point only: see `indexQuery`. */
    before?: { at: number; runId: string };
    limit: number;
  }): Promise<IndexRow[]>;
}

/**
 * Query the buckets and shards the time window touches. Results are sorted by
 * `updatedAt`, newest first, deduplicated by run id, and trimmed to the
 * requested limit. The runs API and dashboard list views call this function
 * from the Worker.
 *
 * The objects are read in waves, newest bucket first: two buckets, then
 * twice as many each wave, up to `MAX_WAVE_TARGETS` objects or
 * `WAVE_ROW_BUDGET` rows (objects times `limit`). Between waves the listing
 * keeps only the `limit` rows the page can still use, so what it holds is
 * bounded by the wave, not by the window. Once those fill the page it stops:
 * a run's row sits in the bucket of its own `updatedAt` (the run computes both
 * from one stamp, see the run's index write), so every row in an older bucket
 * sorts after every row already kept and cannot reach the page. The result is
 * the one reading every object at once gave, row for row; the differential
 * test in `read-plane.test.ts` holds the two side by side.
 *
 * Rows that share an `updatedAt` share a bucket, and keep the order reading
 * every object in (bucket, shard) order gave them: by shard, then as each
 * object returns them (by run id, highest first). `after` resumes from a row
 * in that order.
 */
export async function queryRuns(
  ns: DurableObjectNamespace,
  query: RunsQuery,
  config: IndexConfig = {}
): Promise<IndexRow[]> {
  const shards = config.shards ?? DEFAULT_INDEX_SHARDS;
  const bucketMs = config.bucketMs ?? DEFAULT_INDEX_BUCKET_MS;
  const limit = query.limit ?? 100;
  const cursor = query.after;
  // A page after a row reads nothing newer than that row.
  const until = cursor === undefined ? query.until : Math.min(query.until, cursor.updatedAt);
  if (until < query.since) return [];

  const targets = indexTargets(query.since, until, shards, bucketMs, queryTargetsOf(config));
  if (targets.length === 0) return [];
  const firstBucket = targets[0]!.bucket;
  const lastBucket = targets[targets.length - 1]!.bucket;
  const cursorShard = cursor === undefined ? undefined : shardOf(cursor.runId, shards);

  const read = ({ bucket, shard }: IndexTarget) =>
    retryDOCall(() => {
      const stub = ns.get(
        ns.idFromName(indexDOName(query.env, bucket, shard))
      ) as unknown as IndexQueryStub;
      return stub.indexQuery({
        env: query.env,
        key: `${bucket}:${shard}`,
        since: query.since,
        until,
        status: query.status,
        taskId: query.taskId,
        rootOnly: query.rootOnly,
        concurrencyKey: query.concurrencyKey,
        scheduleKey: query.scheduleKey,
        batchKey: query.batchKey,
        drifted: query.drifted,
        codeVersion: query.codeVersion,
        // A shard before the cursor's takes no row at its stamp, the cursor's
        // own takes the ones after it by run id, a later shard takes them all.
        before:
          cursor === undefined
            ? undefined
            : shard < cursorShard!
              ? { at: cursor.updatedAt, runId: "" }
              : shard === cursorShard
                ? { at: cursor.updatedAt, runId: cursor.runId }
                : { at: cursor.updatedAt + 1, runId: "" },
        limit,
      });
    });

  const waveCap = Math.max(1, Math.floor(Math.min(MAX_WAVE_TARGETS, WAVE_ROW_BUDGET / Math.max(limit, 1)) / shards));
  let kept: Ranked[] = [];
  let buckets = 2;
  for (let hi = lastBucket; hi >= firstBucket; ) {
    const lo = Math.max(firstBucket, hi - Math.min(buckets, waveCap) + 1);
    const wave: IndexTarget[] = [];
    for (let bucket = lo; bucket <= hi; bucket++) {
      for (let shard = 0; shard < shards; shard++) wave.push({ bucket, shard });
    }
    const results = await Promise.all(wave.map(read));
    const ranked: Ranked[] = [];
    results.forEach((rows, w) => {
      const { bucket, shard } = wave[w]!;
      // The position this object had when every object was read in order.
      const t = (bucket - firstBucket) * shards + shard;
      rows.forEach((row, p) => {
        // An index object on older code ignores `before`.
        if (cursor !== undefined && !afterCursor(row, cursor, shards)) return;
        ranked.push({ row, t, p });
      });
    });
    kept = topRows(kept.concat(ranked), limit);
    if (kept.length >= limit) break;
    hi = lo - 1;
    buckets *= 2;
  }
  return kept.map((r) => r.row);
}

/** A row with the place it held when every object was read in (bucket, shard) order. */
interface Ranked {
  row: IndexRow;
  /** Target position. */
  t: number;
  /** Position in that target's reply. */
  p: number;
}

/** Newest first, ties as the all-at-once read left them; one row per run, at most `limit`. */
function topRows(rows: Ranked[], limit: number): Ranked[] {
  rows.sort((a, b) => b.row.updatedAt - a.row.updatedAt || a.t - b.t || a.p - b.p);
  const seen = new Set<string>();
  const out: Ranked[] = [];
  for (const r of rows) {
    if (out.length >= limit) break;
    if (seen.has(r.row.runId)) continue;
    seen.add(r.row.runId);
    out.push(r);
  }
  return out;
}
