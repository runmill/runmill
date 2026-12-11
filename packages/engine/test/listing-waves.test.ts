/**
 * A run listing reads its index objects in waves, newest bucket first, keeps
 * only the rows the page can still use, and stops once the newest buckets fill
 * the page. These tests hold it against the listing it replaced, which read
 * every object at once and merged everything, over random index data: the
 * result must be the same, row for row, for any window, filter and limit. A
 * listing paged with `after` must give the same rows as one long listing.
 */
import { env, runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import {
  DEFAULT_INDEX_BUCKET_MS,
  DEFAULT_INDEX_SHARDS,
  indexDOName,
  indexTargets,
  mulberry32,
  newRunId,
  queryRuns,
  retryDOCall,
  shardOf,
  type IndexRow,
  type RunId,
  type RunsQuery,
} from "../src/index";

declare module "cloudflare:test" {
  interface ProvidedEnv {
    RUNMILL: DurableObjectNamespace;
  }
}

const SHARDS = DEFAULT_INDEX_SHARDS;
const BUCKET = DEFAULT_INDEX_BUCKET_MS;

/** The listing as it was before waves: every object at once, all rows merged. */
async function queryRunsAllAtOnce(ns: DurableObjectNamespace, query: RunsQuery): Promise<IndexRow[]> {
  const limit = query.limit ?? 100;
  if (query.until < query.since) return [];
  const targets = indexTargets(query.since, query.until, SHARDS, BUCKET, 5_000);
  // Read in chunks: the result is the same, and hundreds of fresh objects at
  // once run the local runtime out of SQLite memory.
  const results: IndexRow[][] = [];
  for (let i = 0; i < targets.length; i += 64) {
    results.push(...(await readAll(ns, query, targets.slice(i, i + 64), limit)));
  }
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

function readAll(
  ns: DurableObjectNamespace,
  query: RunsQuery,
  targets: Array<{ bucket: number; shard: number }>,
  limit: number
): Promise<IndexRow[][]> {
  return Promise.all(
    targets.map(({ bucket, shard }) =>
      retryDOCall(() => {
        const stub = ns.get(ns.idFromName(indexDOName(query.env, bucket, shard))) as any;
        return stub.indexQuery({
          env: query.env,
          key: `${bucket}:${shard}`,
          since: query.since,
          until: query.until,
          status: query.status,
          taskId: query.taskId,
          limit,
        }) as Promise<IndexRow[]>;
      })
    )
  );
}

/** The test namespace, counting every object call made through it. */
function counted(): { ns: DurableObjectNamespace; calls: () => number } {
  let calls = 0;
  const ns = {
    idFromName: (name: string) => env.RUNMILL.idFromName(name),
    get: (id: DurableObjectId) => {
      calls++;
      return env.RUNMILL.get(id);
    },
  } as unknown as DurableObjectNamespace;
  return { ns, calls: () => calls };
}

const STATUSES = ["running", "waiting", "completed", "failed", "canceled"] as const;
const TASKS = ["alpha", "beta", "gamma"];

/** Write `rows` straight into the index objects their stamps name. */
async function seed(envName: string, rows: IndexRow[]): Promise<void> {
  const byTarget = new Map<string, IndexRow[]>();
  for (const row of rows) {
    const key = `${Math.floor(row.updatedAt / BUCKET)}:${shardOf(row.runId, SHARDS)}`;
    byTarget.set(key, [...(byTarget.get(key) ?? []), row]);
  }
  await Promise.all(
    [...byTarget].map(async ([key, list]) => {
      const [bucket, shard] = key.split(":").map(Number) as [number, number];
      const stub = env.RUNMILL.get(env.RUNMILL.idFromName(indexDOName(envName, bucket, shard)));
      // Adopt the object, which creates its tables.
      await (stub as any).indexQuery({ env: envName, key, since: 0, until: 0, limit: 1 });
      await runInDurableObject(stub, async (_i, state) => {
        state.storage.transactionSync(() => {
          for (const r of list) {
            state.storage.sql.exec(
              `INSERT INTO index_run (run_id, task_id, status, queue, created_at, updated_at, attempts)
               VALUES (?, ?, ?, 'q', ?, ?, 1)`,
              r.runId,
              r.taskId,
              r.status,
              r.createdAt,
              r.updatedAt
            );
          }
        });
      });
    })
  );
}

/**
 * Random rows over `buckets` hours ending at `end`. Stamps come from a coarse
 * grid so many rows share one, and some runs keep a stale row in an older
 * bucket, the way a run whose old row is not yet deleted looks.
 */
function randomRows(rand: () => number, end: number, buckets: number, count: number): IndexRow[] {
  const rows: IndexRow[] = [];
  const start = end - buckets * BUCKET;
  const stamp = () => start + Math.floor(rand() * buckets * 40) * (BUCKET / 40);
  for (let i = 0; i < count; i++) {
    const runId = newRunId();
    const updatedAt = stamp();
    const row = (at: number): IndexRow => ({
      runId,
      taskId: TASKS[Math.floor(rand() * TASKS.length)]!,
      status: STATUSES[Math.floor(rand() * STATUSES.length)]!,
      queue: "q",
      createdAt: at - 1,
      updatedAt: at,
      attempts: 1,
    });
    rows.push(row(updatedAt));
    if (rand() < 0.1) {
      const older = updatedAt - (1 + Math.floor(rand() * 3)) * BUCKET;
      if (older >= start) rows.push(row(older));
    }
  }
  return rows;
}

const ids = (rows: IndexRow[]) => rows.map((r) => `${r.runId}@${r.updatedAt}:${r.status}`);

describe("run listing in waves", () => {
  it("returns what the all-at-once listing returned, for random windows, filters and limits", async () => {
    const envName = `waves-${crypto.randomUUID().slice(0, 8)}`;
    const rand = mulberry32(20261211);
    const end = (Math.floor(Date.now() / BUCKET) + 1) * BUCKET;
    const buckets = 30;
    await seed(envName, randomRows(rand, end, buckets, 1_500));

    let oldCalls = 0;
    let newCalls = 0;
    for (let i = 0; i < 40; i++) {
      const since = end - Math.floor(rand() * (buckets + 2)) * BUCKET - Math.floor(rand() * BUCKET);
      const until = Math.min(end + BUCKET, since + Math.floor(rand() * (buckets + 3) * BUCKET));
      const filter = rand();
      const query: RunsQuery = {
        env: envName,
        since,
        until,
        status: filter < 0.25 ? STATUSES[Math.floor(rand() * STATUSES.length)] : undefined,
        taskId: filter > 0.75 ? TASKS[Math.floor(rand() * TASKS.length)] : undefined,
        limit: [1, 3, 20, 100, 400, 1_000][Math.floor(rand() * 6)],
      };
      const before = counted();
      const want = await queryRunsAllAtOnce(before.ns, query);
      const after = counted();
      const got = await queryRuns(after.ns, query);
      expect(ids(got), JSON.stringify(query)).toEqual(ids(want));
      oldCalls += before.calls();
      newCalls += after.calls();
    }
    expect(newCalls).toBeLessThan(oldCalls);
  });

  it("pages with `after` to the same rows as one long listing", async () => {
    const envName = `waves-page-${crypto.randomUUID().slice(0, 8)}`;
    const rand = mulberry32(7);
    const end = (Math.floor(Date.now() / BUCKET) + 1) * BUCKET;
    await seed(envName, randomRows(rand, end, 12, 600));
    for (const [limit, status] of [
      [7, undefined],
      [50, undefined],
      [13, "failed"],
    ] as const) {
      const query: RunsQuery = { env: envName, since: end - 12 * BUCKET, until: end, status };
      const all = await queryRunsAllAtOnce(env.RUNMILL, { ...query, limit: 10_000 });
      const paged: IndexRow[] = [];
      const seen = new Set<RunId>();
      let last: IndexRow | undefined;
      for (let page = 0; page < 1_000; page++) {
        const rows = await queryRuns(env.RUNMILL, {
          ...query,
          limit,
          after: last === undefined ? undefined : { updatedAt: last.updatedAt, runId: last.runId },
        });
        for (const row of rows) {
          // A stale row of a run already listed on an earlier page.
          if (seen.has(row.runId)) continue;
          seen.add(row.runId);
          paged.push(row);
        }
        if (rows.length < limit) break;
        last = rows[rows.length - 1];
      }
      expect(ids(paged)).toEqual(ids(all));
    }
  });

  it("a first page of an unfiltered 7 day listing reads the newest buckets only once they fill it", async () => {
    const envName = `waves-7d-${crypto.randomUUID().slice(0, 8)}`;
    const now = Date.now();
    // A busy hour: 150 runs updated in the last few minutes, and a quiet week
    // behind them.
    const rows: IndexRow[] = [];
    for (let i = 0; i < 150; i++) {
      rows.push({ runId: newRunId(), taskId: "alpha", status: "completed", queue: "q", createdAt: now - 60_000, updatedAt: now - i * 1_000, attempts: 1 });
    }
    for (let d = 1; d <= 6; d++) {
      rows.push({ runId: newRunId(), taskId: "beta", status: "failed", queue: "q", createdAt: now - d * 86_400_000, updatedAt: now - d * 86_400_000, attempts: 1 });
    }
    await seed(envName, rows);
    const query: RunsQuery = { env: envName, since: now - 7 * 86_400_000, until: now + 3_600_000, limit: 100 };
    const after = counted();
    const got = await queryRuns(after.ns, query);
    // The all-at-once listing's answer, worked out rather than read: reading
    // 680 fresh objects runs the local runtime out of SQLite memory.
    const want = [...rows].sort((a, b) => b.updatedAt - a.updatedAt).slice(0, 100);
    expect(ids(got)).toEqual(ids(want));
    // It read one object per bucket per shard: 170 hourly buckets on 4 shards.
    const before = indexTargets(query.since, query.until, SHARDS, BUCKET, 5_000).length;
    console.log(`7 day first page: ${before} object calls before, ${after.calls()} after`);
    expect(before).toBe(680);
    // The hour ahead and the current hour, on 4 shards.
    expect(after.calls()).toBe(8);
  });
});
