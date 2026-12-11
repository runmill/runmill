/**
 * Run objects write status rows to index objects selected by environment,
 * time bucket, and a shard derived from the run id. Time-window queries read
 * each matching shard and merge the results without using D1.
 */
import { env, runInDurableObject } from "cloudflare:test";
import superjson from "superjson";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { type RunId,
  chaosFaults,
  DEFAULT_INDEX_BUCKET_MS,
  DEFAULT_INDEX_SHARDS,
  newRunId,
  setChaosInjector,
  shardOf,
  indexDOName,
  parseDuration,
  tagDOName,
  type IndexRow,
  queryRuns,
  queueDOName,
  runDOName,
  type QueueStats,
  type RunSnapshot,
} from "../src/index";

declare module "cloudflare:test" {
  interface ProvidedEnv {
    RUNMILL: DurableObjectNamespace;
  }
}

interface QueueStub {
  enqueue(item: {
    env: string;
    queue: string;
    taskId: string;
    payload: string;
  }): Promise<{ runId: RunId }>;
  stats(): Promise<QueueStats>;
}

interface RunStub {
  start(opts: { env: string; runId: RunId; taskId: string; payload: string; tags?: string[] }): Promise<unknown>;
  getState(): Promise<RunSnapshot>;
  completeWaitpoint(tokenId: string, resultJson: string): Promise<boolean>;
  advanceClock(ms: number): Promise<void>;
}

let uniq = 0;
let testEnv = "";
beforeEach(() => {
  testEnv = `rp${++uniq}`;
});
afterEach(() => {
  setChaosInjector(testEnv, undefined);
});

const stub = <T>(name: string) => env.RUNMILL.get(env.RUNMILL.idFromName(name)) as unknown as T;
const payload = (v: unknown) => superjson.stringify(v);

async function drainQueue(queue: string, taskId: string, payloads: unknown[]): Promise<string[]> {
  const q = stub<QueueStub>(queueDOName(testEnv, queue));
  const ids: string[] = [];
  for (const p of payloads) {
    const { runId } = await q.enqueue({ env: testEnv, queue, taskId, payload: payload(p) });
    ids.push(runId);
  }
  const deadline = Date.now() + 20_000;
  for (;;) {
    const s = await q.stats();
    if (s.pending + s.executing + s.parked === 0) return ids;
    if (Date.now() > deadline) throw new Error("queue did not drain");
    await new Promise((r) => setTimeout(r, 10));
  }
}

async function pollQuery(
  args: Parameters<typeof queryRuns>[1],
  pred: (rows: Awaited<ReturnType<typeof queryRuns>>) => boolean
) {
  const deadline = Date.now() + 20_000;
  for (;;) {
    const rows = await queryRuns(env.RUNMILL, args);
    if (pred(rows)) return rows;
    if (Date.now() > deadline) throw new Error(`query never converged; last: ${JSON.stringify(rows)}`);
    await new Promise((r) => setTimeout(r, 15));
  }
}

const window = () => ({ since: Date.now() - parseDuration("1h"), until: Date.now() + parseDuration("4h") });

describe("sharded read plane", () => {
  it("lists runs across shards with status and task filters", async () => {
    const okIds = await drainQueue("simple", "simple", [{ n: 1 }, { n: 2 }, { n: 3 }, { n: 4 }, { n: 5 }]);
    const boomIds = await drainQueue("boom", "boom", [null, null, null]);

    const failed = await pollQuery(
      { env: testEnv, ...window(), status: "failed" },
      (rows) => rows.length === 3
    );
    expect(new Set(failed.map((r) => r.runId))).toEqual(new Set(boomIds));
    expect(failed.every((r) => r.taskId === "boom" && r.errorName === "AbortRunError")).toBe(true);

    const completed = await pollQuery(
      { env: testEnv, ...window(), status: "completed" },
      (rows) => rows.length === 5
    );
    expect(new Set(completed.map((r) => r.runId))).toEqual(new Set(okIds));

    const byTask = await queryRuns(env.RUNMILL, { env: testEnv, ...window(), taskId: "simple" });
    expect(byTask).toHaveLength(5);

    const limited = await queryRuns(env.RUNMILL, { env: testEnv, ...window(), limit: 2 });
    expect(limited).toHaveLength(2);
  });

  it("environments are isolated in the index", async () => {
    await drainQueue("simple", "simple", [{ n: 1 }]);
    const other = await queryRuns(env.RUNMILL, { env: "some-other-env", ...window() });
    expect(other).toHaveLength(0);
  });

  it("a run that crosses a time bucket keeps exactly one index row", async () => {
    const q = stub<QueueStub>(queueDOName(testEnv, "gate"));
    const { runId } = await q.enqueue({
      env: testEnv,
      queue: "gate",
      taskId: "gate",
      payload: payload({ token: `move-${testEnv}` }),
    });

    // Parked in the current bucket first.
    await pollQuery(
      { env: testEnv, ...window(), status: "waiting" },
      (rows) => rows.some((r) => r.runId === runId)
    );

    // Jump the run's virtual clock two buckets ahead, then finish it there.
    const run = stub<RunStub>(runDOName(testEnv, runId));
    await run.advanceClock(2 * DEFAULT_INDEX_BUCKET_MS);
    await run.completeWaitpoint(`move-${testEnv}`, payload({ done: true }));

    const win = { since: Date.now() - parseDuration("1h"), until: Date.now() + 3 * DEFAULT_INDEX_BUCKET_MS };
    const rows = await pollQuery(
      { env: testEnv, ...win },
      (r) => r.some((x) => x.runId === runId && x.status === "completed")
    );
    // Only the new bucket retains the run row. The old bucket row is deleted.
    expect(rows.filter((r) => r.runId === runId)).toHaveLength(1);

    // The old bucket no longer returns the run after the move completes.
    const oldWindow = { since: Date.now() - parseDuration("1h"), until: Date.now() + parseDuration("10m") };
    await pollQuery({ env: testEnv, ...oldWindow }, (r) => !r.some((x) => x.runId === runId));
  });
});

describe("index and tag rows under out-of-order writes", () => {
  // A run's index writes can land out of order: `start` awaits its first
  // write while a repeated start or a rescue resume runs the pass and settles
  // the run, so a retried `running` write can arrive after `completed`.
  for (const role of ["index", "tag"] as const) {
    it(`the ${role} row keeps a finished status against a late live write and an older write`, async () => {
      const envName = `index-order-${role}-${Date.now()}`;
      const name = role === "index" ? indexDOName(envName, 1, 0) : tagDOName(envName, "t");
      const stub = env.RUNMILL.get(env.RUNMILL.idFromName(name)) as unknown as {
        upsertIndexRun(args: { env: string; key: string; row: IndexRow }): Promise<void>;
        upsertTagRun(args: { env: string; key: string; row: IndexRow }): Promise<void>;
      };
      const upsert = (row: IndexRow) =>
        role === "index"
          ? stub.upsertIndexRun({ env: envName, key: "1:0", row })
          : stub.upsertTagRun({ env: envName, key: "t", row });
      const stored = () =>
        runInDurableObject(stub as unknown as DurableObjectStub, async (_i, state) =>
          state.storage.sql
            .exec(`SELECT run_id, status, updated_at FROM index_run ORDER BY run_id`)
            .toArray()
            .map((r) => `${r.run_id}:${r.status}@${r.updated_at}`)
        );
      // A tag object also sends each row to live views, which must not see
      // the writes the listing drops.
      const live: string[] = [];
      let ws: WebSocket | undefined;
      if (role === "tag") {
        const res = await (stub as unknown as DurableObjectStub).fetch(
          `https://runmill/stream?env=${envName}&tag=t`,
          { headers: { Upgrade: "websocket" } }
        );
        ws = res.webSocket!;
        ws.accept();
        ws.addEventListener("message", (evt) => {
          const msg = JSON.parse(String((evt as MessageEvent).data)) as { type: string; run?: IndexRow };
          if (msg.type === "run") live.push(`${msg.run!.runId}:${msg.run!.status}@${msg.run!.updatedAt}`);
        });
      }
      const base = { taskId: "simple", queue: "q", createdAt: 1_000 } as const;
      const row = (runId: string, status: IndexRow["status"], updatedAt: number): IndexRow => ({
        ...base,
        runId: runId as RunId,
        status,
        updatedAt,
      });

      // In order: queued, running, completed.
      await upsert(row("run_a", "running", 1_000));
      await upsert(row("run_a", "completed", 2_000));
      // The start's retried `running` write, computed before the completion.
      await upsert(row("run_a", "running", 1_000));
      // A live status stamped later still does not reopen a finished run.
      await upsert(row("run_a", "waiting", 3_000));
      // A live row takes a newer live write and drops an older one.
      await upsert(row("run_b", "waiting", 2_000));
      await upsert(row("run_b", "running", 1_500));
      await upsert(row("run_b", "running", 2_500));
      // A finished row still takes a newer finished write.
      await upsert(row("run_c", "failed", 1_000));
      await upsert(row("run_c", "canceled", 1_200));
      expect(await stored()).toEqual(["run_a:completed@2000", "run_b:running@2500", "run_c:canceled@1200"]);
      if (ws) {
        await new Promise((r) => setTimeout(r, 100));
        ws.close();
        expect(live).toEqual([
          "run_a:running@1000",
          "run_a:completed@2000",
          "run_b:waiting@2000",
          "run_b:running@2500",
          "run_c:failed@1000",
          "run_c:canceled@1200",
        ]);
      }
    });
  }
});

describe("index rows across a bucket move under a slow write", () => {
  // `start` awaits its first index write. If that write is slow, a repeated
  // start runs the pass meanwhile and settles the run, and when the clock has
  // crossed a bucket by then, the settle writes into a newer bucket. The slow
  // `running` write then lands in the older bucket after the run moved on.
  // The index object orders writes inside one bucket; it cannot see across
  // buckets, so the run has to clean up behind it.
  it("leaves one finished row in the newer bucket and nothing in the older one", async () => {
    const runId = newRunId();
    const tag = `xb-${testEnv}`;
    const run = stub<RunStub>(runDOName(testEnv, runId));
    // Exactly the run's first index write, held back before it reaches the
    // index object.
    setChaosInjector(testEnv, {
      seed: 1,
      rate: 1,
      methods: ["upsertIndexRun"],
      modes: ["delay"],
      delayMs: 1_500,
      maxFaults: 1,
    });
    const startArgs = { env: testEnv, runId, taskId: "simple", payload: payload({ n: 1 }), tags: [tag] };
    const first = run.start(startArgs);
    // Let the first start reach its index write.
    const deadline = Date.now() + 5_000;
    while (chaosFaults(testEnv).length === 0) {
      if (Date.now() > deadline) throw new Error("the first index write was never sent");
      await new Promise((r) => setTimeout(r, 5));
    }
    const slowBucket = chaosFaults(testEnv)[0]!.target;
    // Two buckets later, a repeated start runs the pass and settles the run.
    await run.advanceClock(2 * DEFAULT_INDEX_BUCKET_MS);
    await run.start(startArgs);
    expect((await run.getState()).status).toBe("completed");
    await first;

    const shard = shardOf(runId, DEFAULT_INDEX_SHARDS);
    const rowsIn = (name: string) =>
      runInDurableObject(
        stub<DurableObjectStub>(name),
        async (_i, state) => {
          try {
            return state.storage.sql
              .exec(`SELECT status FROM index_run WHERE run_id = ?`, runId)
              .toArray()
              .map((r) => String(r.status));
          } catch {
            return []; // An object that never took a row has no table.
          }
        }
      );
    const win = { since: Date.now() - parseDuration("1h"), until: Date.now() + 3 * DEFAULT_INDEX_BUCKET_MS };
    const listed = (await queryRuns(env.RUNMILL, { env: testEnv, ...win })).filter((r) => r.runId === runId);
    expect(listed.map((r) => r.status)).toEqual(["completed"]);
    const finishedBucket = indexDOName(testEnv, Math.floor(listed[0]!.updatedAt / DEFAULT_INDEX_BUCKET_MS), shard);
    expect(finishedBucket).not.toBe(slowBucket);
    expect(await rowsIn(finishedBucket)).toEqual(["completed"]);
    // Whatever the slow write put in the older bucket is gone.
    expect(await rowsIn(slowBucket)).toEqual([]);
    // The tag object orders its own writes, so the late `running` row never
    // replaces the finished one there.
    const tagged = await runInDurableObject(stub<DurableObjectStub>(tagDOName(testEnv, tag)), async (_i, state) =>
      state.storage.sql.exec(`SELECT status FROM index_run WHERE run_id = ?`, runId).toArray()
    );
    expect(tagged.map((r) => String(r.status))).toEqual(["completed"]);
  });
});
