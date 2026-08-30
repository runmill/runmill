/**
 * Run objects write status rows to index objects selected by environment,
 * time bucket, and a shard derived from the run id. Time-window queries read
 * each matching shard and merge the results without using D1.
 */
import {  env } from "cloudflare:test";
import superjson from "superjson";
import { beforeEach, describe, expect, it } from "vitest";
import { type RunId,
  DEFAULT_INDEX_BUCKET_MS,
  parseDuration,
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
  getState(): Promise<RunSnapshot>;
  completeWaitpoint(tokenId: string, resultJson: string): Promise<boolean>;
  advanceClock(ms: number): Promise<void>;
}

let uniq = 0;
let testEnv = "";
beforeEach(() => {
  testEnv = `rp${++uniq}`;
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
