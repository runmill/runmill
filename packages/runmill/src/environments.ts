/**
 * Retire a whole Runmill environment. `destroyEnvironment` walks the objects
 * an environment owns and wipes their stored state, which is how a branch
 * environment is cleaned up once its deployment is gone.
 *
 * Every Durable Object name is built from the environment passed in, not from
 * the caller's own environment, so one deployment can retire any environment
 * that shares its namespace binding.
 */
import {
  alertDOName,
  batchDirDOName,
  batchDOName,
  bulkDirDOName,
  bulkDOName,
  BULK_LIST_LIMIT_MAX,
  MAX_BATCH_LIST_LIMIT,
  DEFAULT_INDEX_BUCKET_MS,
  DEFAULT_INDEX_SHARDS,
  EngineError,
  indexDOName,
  parseDuration,
  queryRuns,
  queueShardDOName,
  retryDOCall,
  runDOName,
  scheduleDOName,
  tagDOName,
  tokenDirDOName,
  tokenDOName,
  type BatchId,
  type BulkId,
  type DurationInput,
  type RunDestroyResult,
} from "@runmill/engine";
import { resolveTarget } from "./env";
import { queueShardsOf } from "./queue";
import { knownQueues } from "./queues";
import { allRegisteredSchedules } from "./schedule";

export interface DestroyEnvironmentOptions {
  /**
   * Must equal the environment name exactly. This echo is the only thing
   * between a mistyped argument and a deleted environment.
   */
  confirm: string;
  /** Worker bindings to use when called outside `withRunmill`. */
  env?: unknown;
  /**
   * How far back to walk run index buckets. Defaults to `"90d"`. Runs that
   * last changed before this window are not found.
   */
  since?: DurationInput;
}

/** Objects whose stored state this call wiped. */
export interface DestroyEnvironmentSummary {
  runs: number;
  /** Queue shards that held state. Every known shard is paused and wiped. */
  queues: number;
  schedules: number;
  tags: number;
  /** Waitpoint token directories reached through the runs parked on them. */
  tokens: number;
  /** Index objects wiped, which is every bucket and shard in the window. */
  indexBuckets: number;
}

interface RunDestroyStub {
  destroy(): Promise<RunDestroyResult>;
}

interface DestroySelfStub {
  destroySelf(): Promise<{ destroyed: boolean }>;
}

interface QueuePauseStub {
  pauseQueue(): Promise<unknown>;
}

interface ScheduleDeleteStub {
  deleteSchedule(): Promise<boolean>;
}

interface AlertHubStub {
  listSchedules(args: { env: string }): Promise<string[]>;
}

interface BulkDirectoryStub {
  listBulk(args: { env: string; limit?: number }): Promise<Array<{ bulkId: BulkId }>>;
}

interface BatchDirectoryStub {
  listBatches(args: { env: string; limit?: number }): Promise<Array<{ batchId: BatchId }>>;
}

/** Index buckets read by one `queryRuns` call, under its fan-out ceiling. */
const BUCKETS_PER_QUERY = 200;
/** Run index rows read per page while draining one chunk of the window. */
const RUNS_PER_PAGE = 500;
/** Pages drained from one chunk before the walk moves on. */
const MAX_PAGES = 200;

/** True when a Durable Object holds no state because no call reached it. */
function isUninitialized(err: unknown): boolean {
  return err instanceof Error && err.message.includes("not initialized");
}

/** Wipe one object's storage. Returns false when the name held nothing. */
async function wipe(ns: DurableObjectNamespace, name: string): Promise<boolean> {
  const stub = ns.get(ns.idFromName(name)) as unknown as DestroySelfStub;
  const { destroyed } = await retryDOCall(() => stub.destroySelf());
  return destroyed;
}

/**
 * Wipe every Durable Object of one environment: queues, runs, waitpoint token
 * objects, tags, schedules, the run index, the alert hub, the environment's
 * waitpoint directory, and its bulk actions with their directory.
 *
 * ```ts
 * await destroyEnvironment("feature-x", { confirm: "feature-x", env });
 * ```
 *
 * `confirm` must equal `envName`; anything else throws before the first object
 * is touched. The call is safe to repeat: each step is idempotent, so a run
 * interrupted halfway can simply be started again.
 *
 * Order matters. Queues pause first so nothing new dispatches, runs go next so
 * no queue re-dispatches a half-deleted run, and the alert hub goes last
 * because it holds the only enumeration of the environment's schedules.
 *
 * Two limits are worth stating plainly:
 *
 * - Runs whose index rows fall outside `since`, and the token directories of
 *   runs that retention already removed, are not found. They age out on their
 *   own retention periods.
 * - "Destroy" means emptying stored state. Cloudflare has no API for deleting
 *   an object identity, and an object that is never addressed again is never
 *   billed, so an emptied object costs nothing.
 */
export async function destroyEnvironment(
  envName: string,
  opts: DestroyEnvironmentOptions
): Promise<DestroyEnvironmentSummary> {
  if (typeof envName !== "string" || envName === "") {
    throw new EngineError("destroyEnvironment: an environment name is required");
  }
  if (opts.confirm !== envName) {
    throw new EngineError(
      `destroyEnvironment("${envName}"): confirm must equal the environment name. ` +
        "Nothing was destroyed."
    );
  }
  const { ns } = resolveTarget(opts.env, "destroyEnvironment");
  const summary: DestroyEnvironmentSummary = {
    runs: 0,
    queues: 0,
    schedules: 0,
    tags: 0,
    tokens: 0,
    indexBuckets: 0,
  };

  // 1. Stop dispatch everywhere before anything is deleted.
  const shards: Array<{ queue: string; shard: number }> = [];
  for (const queue of knownQueues()) {
    for (let shard = 0; shard < queueShardsOf(queue); shard++) shards.push({ queue, shard });
  }
  for (const { queue, shard } of shards) {
    const stub = ns.get(
      ns.idFromName(queueShardDOName(envName, queue, shard))
    ) as unknown as QueuePauseStub;
    await retryDOCall(() => stub.pauseQueue());
  }

  // 2. Walk the index window and destroy every run it names, collecting the
  //    tags and waitpoint tokens only the run itself knows about.
  const bucketMs = DEFAULT_INDEX_BUCKET_MS;
  const now = Date.now();
  const since = now - parseDuration(opts.since ?? "90d");
  // Runs on a virtual clock write index rows ahead of real time.
  const until = now + bucketMs;
  const firstBucket = Math.floor(since / bucketMs);
  const lastBucket = Math.floor(until / bucketMs);
  const tags = new Set<string>();
  const tokens = new Set<string>();
  const seen = new Set<string>();

  for (let bucket = firstBucket; bucket <= lastBucket; bucket += BUCKETS_PER_QUERY) {
    const chunkSince = bucket * bucketMs;
    const chunkUntil = Math.min(bucket + BUCKETS_PER_QUERY, lastBucket + 1) * bucketMs - 1;
    for (let page = 0; page < MAX_PAGES; page++) {
      const rows = await queryRuns(ns, {
        env: envName,
        since: chunkSince,
        until: chunkUntil,
        limit: RUNS_PER_PAGE,
      });
      // A destroyed run removes its own index row, so the next query returns
      // the next page. Rows left by a run that is already gone would otherwise
      // repeat forever, so the walk stops when a page adds nothing new.
      const fresh = rows.filter((row) => !seen.has(row.runId));
      if (fresh.length === 0) break;
      for (const row of fresh) {
        seen.add(row.runId);
        const stub = ns.get(
          ns.idFromName(runDOName(envName, row.runId))
        ) as unknown as RunDestroyStub;
        const result = await retryDOCall(() => stub.destroy());
        if (result.destroyed) summary.runs++;
        for (const tag of result.tags) tags.add(tag);
        for (const tokenId of result.tokenIds) {
          if (tokens.has(tokenId)) continue;
          tokens.add(tokenId);
          if (await wipe(ns, tokenDOName(envName, tokenId))) summary.tokens++;
        }
      }
    }
  }

  // 3. Tag objects hold their own copy of the run rows.
  for (const tag of tags) {
    if (await wipe(ns, tagDOName(envName, tag))) summary.tags++;
  }

  // 4. Deactivate schedules before wiping them, so a tick that is already due
  //    does not enqueue work into the queues wiped below. The hub's registry
  //    lists dynamic schedules, which no deployment can name from its code.
  const hub = ns.get(ns.idFromName(alertDOName(envName))) as unknown as AlertHubStub;
  const scheduleKeys = new Set(await retryDOCall(() => hub.listSchedules({ env: envName })));
  for (const handle of allRegisteredSchedules()) scheduleKeys.add(handle.id);
  for (const key of scheduleKeys) {
    const name = scheduleDOName(envName, key);
    try {
      await retryDOCall(() =>
        (ns.get(ns.idFromName(name)) as unknown as ScheduleDeleteStub).deleteSchedule()
      );
    } catch (err) {
      // A registered schedule this environment never reconciled has no state.
      if (!isUninitialized(err)) throw err;
    }
    if (await wipe(ns, name)) summary.schedules++;
  }

  // 5. Queues go after the runs so nothing re-dispatched a run mid-deletion.
  for (const { queue, shard } of shards) {
    if (await wipe(ns, queueShardDOName(envName, queue, shard))) summary.queues++;
  }

  // 6. The index and the hub last: both were read above.
  for (let bucket = firstBucket; bucket <= lastBucket; bucket++) {
    for (let shard = 0; shard < DEFAULT_INDEX_SHARDS; shard++) {
      if (await wipe(ns, indexDOName(envName, bucket, shard))) summary.indexBuckets++;
    }
  }
  await wipe(ns, alertDOName(envName));
  // The waitpoint directory is a listing over the token objects wiped above,
  // so it empties with them. It is not counted: the summary reports objects
  // that held work, and one directory per environment is not a quantity worth
  // reporting.
  await wipe(ns, tokenDirDOName(envName));
  // Bulk actions are reached through their own directory, which is the only
  // enumeration of them, and wiped before it so nothing is left unreachable.
  // Like the waitpoint directory they are not counted: they record operator
  // actions rather than work the environment was doing. An action the
  // directory's row cap dropped keeps its object, which nothing addresses
  // again and nothing bills for.
  try {
    const dir = ns.get(ns.idFromName(bulkDirDOName(envName))) as unknown as BulkDirectoryStub;
    const actions = await retryDOCall(() =>
      dir.listBulk({ env: envName, limit: BULK_LIST_LIMIT_MAX })
    );
    for (const action of actions) await wipe(ns, bulkDOName(envName, action.bulkId));
  } catch (err) {
    // An environment that never ran a bulk action has no directory at all.
    if (!isUninitialized(err)) throw err;
  }
  await wipe(ns, bulkDirDOName(envName));

  // Batch objects are reached the same way, through the only enumeration of
  // them. They are not counted for the same reason: one row per batch is a view
  // of what the environment did, and the member runs it created were already
  // destroyed above. A batch the directory's row cap dropped, or one retention
  // already pruned, keeps an object nothing addresses again and nothing bills
  // for.
  try {
    const dir = ns.get(ns.idFromName(batchDirDOName(envName))) as unknown as BatchDirectoryStub;
    const rows = await retryDOCall(() =>
      dir.listBatches({ env: envName, limit: MAX_BATCH_LIST_LIMIT })
    );
    for (const row of rows) await wipe(ns, batchDOName(envName, row.batchId));
  } catch (err) {
    // An environment that never ran a batch has no directory at all.
    if (!isUninitialized(err)) throw err;
  }
  await wipe(ns, batchDirDOName(envName));

  return summary;
}
