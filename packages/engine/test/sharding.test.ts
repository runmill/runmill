/**
 * Queue sharding. A sharded queue spreads work over several queue Durable
 * Objects, each enforcing its share of the queue's concurrency budget.
 * Producers route with `shardIndexFor`, so a concurrency key or an idempotency
 * key always reaches the same shard.
 */
import { defineRunmill } from "../src/do/index";
import {  env } from "cloudflare:test";
import superjson from "superjson";
import { beforeEach, describe, expect, it } from "vitest";
import { type RunId,
  isBatchId,
  parseDuration,
  queueDOName,
  queueShardDOName,
  queueShardKey,
  runDOName,
  scheduleDOName,
  shardIndexFor,
} from "../src/index";
import type { QueueStats, RunSnapshot, ScheduleState } from "../src/index";
import { registry, shardEvents } from "./fixtures/worker";

declare module "cloudflare:test" {
  interface ProvidedEnv {
    RUNMILL: DurableObjectNamespace;
  }
}

interface EnqueueItem {
  taskId: string;
  payload: string;
  runId?: RunId;
  idempotencyKey?: string;
  concurrencyKey?: string;
}

interface QueueStub {
  enqueue(item: EnqueueItem & { env: string; queue: string }): Promise<{
    runId: RunId;
    deduplicated: boolean;
  }>;
  stats(): Promise<QueueStats>;
  pauseQueue(): Promise<QueueStats>;
  resumeQueue(): Promise<QueueStats>;
}

interface ScheduleStub {
  configureSchedule(args: {
    env: string;
    key: string;
    taskId: string;
    queue: string;
    everyMs?: number;
    active: boolean;
    payloadJson?: string;
  }): Promise<ScheduleState>;
  advanceClock(ms: number): Promise<void>;
}

interface RunStub {
  getState(): Promise<RunSnapshot>;
  completeWaitpoint(tokenId: string, resultJson: string): Promise<boolean>;
  children(): Promise<Array<{ runId: RunId; taskId: string }>>;
}

/** Shard count of the `sharded` and `sharded-kids` fixture queues. */
const SHARDS = 2;

let uniq = 0;
const stub = <T>(name: string) => env.RUNMILL.get(env.RUNMILL.idFromName(name)) as unknown as T;
// Fresh env per test isolates queue DOs without cross-test state.
let testEnv = "";
beforeEach(() => {
  testEnv = `s${++uniq}`;
  shardEvents.length = 0;
});

function shard(queue: string, index: number) {
  const s = stub<QueueStub>(queueShardDOName(testEnv, queue, index));
  return {
    stats: () => s.stats(),
    pause: () => s.pauseQueue(),
    resume: () => s.resumeQueue(),
  };
}

/**
 * Enqueue through the routing rule every producer uses: a concurrency key wins,
 * then an idempotency key, then the run id.
 */
async function enqueueRouted(
  queue: string,
  item: EnqueueItem
): Promise<{ runId: RunId; deduplicated: boolean; shard: number }> {
  const route = item.concurrencyKey ?? item.idempotencyKey ?? item.runId!;
  const index = shardIndexFor(route, SHARDS);
  const s = stub<QueueStub>(queueShardDOName(testEnv, queue, index));
  const result = await s.enqueue({ env: testEnv, queue: queueShardKey(queue, index), ...item });
  return { ...result, shard: index };
}

/** Run ids that route to one chosen shard, so a test can target one object. */
function idsForShard(index: number, count: number, seed: string): RunId[] {
  const ids: RunId[] = [];
  for (let i = 0; ids.length < count; i++) {
    const id: RunId = `run_${seed}-${i}`;
    if (shardIndexFor(id, SHARDS) === index) ids.push(id);
  }
  return ids;
}

const runStub = (runId: RunId) => stub<RunStub>(runDOName(testEnv, runId));
const payload = (v: unknown) => superjson.stringify(v);

async function waitFor<T>(fn: () => Promise<T>, pred: (v: T) => boolean, ms = 20_000): Promise<T> {
  const deadline = Date.now() + ms;
  let last: unknown;
  for (;;) {
    try {
      const v = await fn();
      last = v;
      if (pred(v)) return v;
    } catch (err) {
      last = err; // The run object may not have been dispatched yet.
    }
    if (Date.now() > deadline) throw new Error(`waitFor timed out; last: ${String(last)}`);
    await new Promise((r) => setTimeout(r, 10));
  }
}

/** Highest number of `shard-work` bodies that ever overlapped. */
function peakOverlap(): number {
  const ordered = [...shardEvents].sort((a, b) => a.at - b.at || (a.kind === "end" ? -1 : 1));
  let executing = 0;
  let peak = 0;
  for (const e of ordered) {
    executing += e.kind === "start" ? 1 : -1;
    peak = Math.max(peak, executing);
  }
  return peak;
}

const startOrder = () => shardEvents.filter((e) => e.kind === "start").map((e) => e.tag);
const drained = (s: QueueStats) => s.pending + s.executing + s.parked === 0;
const drainedAll = async () => {
  for (let i = 0; i < SHARDS; i++) await waitFor(() => shard("sharded", i).stats(), drained, 8000);
};

describe("queue sharding", () => {
  it("runs one item per shard at once under a split concurrency budget", async () => {
    // `sharded` allows 2 runs over 2 shards, so each shard admits one.
    const [a0, a1] = idsForShard(0, 2, "spread");
    const [b0, b1] = idsForShard(1, 2, "spread");
    for (const id of [a0, b0, a1, b1]) {
      await enqueueRouted("sharded", {
        taskId: "shard-work",
        payload: payload({ tag: id!, ms: 300 }),
        runId: id,
      });
    }

    // Both shards dispatch at the same time, and neither doubles up.
    await waitFor(() => shard("sharded", 0).stats(), (s) => s.executing === 1);
    await waitFor(() => shard("sharded", 1).stats(), (s) => s.executing === 1);

    await drainedAll();
    expect(startOrder()).toHaveLength(4);
    expect(peakOverlap()).toBe(2);
  }, 20_000);

  it("keeps one concurrency key on one shard, which serializes its lane", async () => {
    const results = [];
    for (const tag of ["k1", "k2", "k3"]) {
      results.push(
        await enqueueRouted("sharded", {
          taskId: "shard-work",
          payload: payload({ tag }),
          concurrencyKey: "org-a",
        })
      );
    }
    // A lane never spans shards, so the whole lane shares one shard's budget.
    expect(new Set(results.map((r) => r.shard)).size).toBe(1);

    await drainedAll();
    expect(startOrder()).toHaveLength(3);
    expect(peakOverlap()).toBe(1);
  }, 20_000);

  it("deduplicates an idempotency key on a sharded queue", async () => {
    const first = await enqueueRouted("sharded", {
      taskId: "shard-work",
      payload: payload({ tag: "d1" }),
      runId: "run_dedup-run-a",
      idempotencyKey: "invoice-42",
    });
    const second = await enqueueRouted("sharded", {
      taskId: "shard-work",
      payload: payload({ tag: "d2" }),
      runId: "run_dedup-run-b",
      idempotencyKey: "invoice-42",
    });

    // The key routes both enqueues to the shard that owns its dedup table.
    expect(second.shard).toBe(first.shard);
    expect(second.runId).toBe(first.runId);
    expect(second.deduplicated).toBe(true);

    await drainedAll();
    expect(startOrder()).toEqual(["d1"]);
  });

  it("dispatches nothing while every shard is paused and drains on resume", async () => {
    for (let i = 0; i < SHARDS; i++) await shard("sharded", i).pause();

    const ids = [idsForShard(0, 1, "held")[0]!, idsForShard(1, 1, "held")[0]!];
    for (const id of ids) {
      await enqueueRouted("sharded", {
        taskId: "shard-work",
        payload: payload({ tag: id }),
        runId: id,
      });
    }

    await new Promise((r) => setTimeout(r, 60));
    for (let i = 0; i < SHARDS; i++) {
      expect(await shard("sharded", i).stats()).toMatchObject({ pending: 1, paused: true });
    }
    expect(startOrder()).toEqual([]);

    for (let i = 0; i < SHARDS; i++) {
      expect(await shard("sharded", i).resume()).toMatchObject({ paused: false });
    }
    await drainedAll();
    expect(startOrder().sort()).toEqual([...ids].sort());
  }, 20_000);

  it("re-acquires a waiting run's slot on the shard that dispatched it", async () => {
    const gateId = idsForShard(1, 1, "gate")[0]!;
    const { shard: index } = await enqueueRouted("sharded", {
      taskId: "gate",
      payload: payload({ token: "shard-gate" }),
      runId: gateId,
    });
    expect(index).toBe(1);

    // The run reports `waiting` a moment before it releases its slot.
    await waitFor(() => shard("sharded", 1).stats(), (s) => s.parked === 1);
    expect(await shard("sharded", 0).stats()).toMatchObject({ pending: 0, executing: 0, parked: 0 });

    // The run stored the dispatching shard's key, so its wake, slot
    // re-acquisition, and finish all reach shard 1.
    await runStub(gateId).completeWaitpoint("shard-gate", payload({ ok: true }));
    const done = await waitFor(
      () => runStub(gateId).getState(),
      (s) => s.status === "completed"
    );
    expect(superjson.parse(done.output!)).toBe("gated:shard-gate");
    await waitFor(() => shard("sharded", 1).stats(), drained);
  }, 20_000);

  it("spreads batch children over the child queue's shards", async () => {
    for (let i = 0; i < SHARDS; i++) await shard("sharded-kids", i).pause();

    const rows = [1, 2, 3, 4, 5, 6, 7, 8];
    const parentQueue = stub<QueueStub>(queueDOName(testEnv, "shard-parent"));
    const { runId } = await parentQueue.enqueue({
      env: testEnv,
      queue: "shard-parent",
      taskId: "shard-parent",
      payload: payload({ rows }),
    });

    const parked = await waitFor(
      () => runStub(runId).getState(),
      (s) => s.status === "waiting"
    );
    // The memoized spawn now holds only the batch and its size: the member
    // specs live on the batch object, so the memo stays the same few dozen
    // bytes whether the batch has eight members or eight million.
    const spawn = parked.steps.find((e) => e.id === "$spawn");
    const { batchId, total } = superjson.parse(spawn!.result!) as {
      batchId: string;
      total: number;
    };
    expect(isBatchId(batchId)).toBe(true);
    expect(total).toBe(rows.length);
    // The parent parks on one waitpoint for the whole batch rather than one
    // per member, which is what makes it wake once.
    expect(parked.steps.filter((e) => e.tokenId?.startsWith("$batch:") === true)).toHaveLength(1);
    expect(parked.steps.some((e) => e.tokenId?.startsWith("$child:") === true)).toBe(false);

    // The batch object mints the child ids, and the queue records them on the
    // run that made the call, so the parent is still where a trace links them.
    const children = await waitFor(
      () => runStub(runId).children(),
      (c) => c.length === rows.length
    );
    const childIds = children.map((c) => c.runId);

    // A child has no concurrency key, so its own idempotency key routes it.
    for (let i = 0; i < SHARDS; i++) {
      const expected = childIds.filter(
        (id) => shardIndexFor(`child:${id}`, SHARDS) === i
      ).length;
      await waitFor(() => shard("sharded-kids", i).stats(), (s) => s.pending === expected);
    }

    for (let i = 0; i < SHARDS; i++) await shard("sharded-kids", i).resume();
    const done = await waitFor(
      () => runStub(runId).getState(),
      (s) => s.status === "completed",
      15_000
    );
    expect(superjson.parse(done.output!)).toEqual(rows.map((r) => r * 2));
  }, 30_000);

  it("routes a schedule tick with the tick's own idempotency key", async () => {
    for (let i = 0; i < SHARDS; i++) await shard("sharded", i).pause();

    const s = stub<ScheduleStub>(scheduleDOName(testEnv, "shard-beat"));
    const state = await s.configureSchedule({
      env: testEnv,
      key: "shard-beat",
      taskId: "shard-work",
      queue: "sharded",
      everyMs: parseDuration("15m"),
      active: true,
      payloadJson: payload({ tag: "tick" }),
    });
    const tick = state.nextTick!;
    await s.advanceClock(parseDuration("16m"));

    // A repeated alarm reaches the same shard, where the key already exists.
    const expected = shardIndexFor(`sched:shard-beat:${tick}`, SHARDS);
    expect(await shard("sharded", expected).stats()).toMatchObject({ pending: 1 });
    expect(await shard("sharded", SHARDS - 1 - expected).stats()).toMatchObject({ pending: 0 });

    for (let i = 0; i < SHARDS; i++) await shard("sharded", i).resume();
    await drainedAll();
    expect(startOrder()).toEqual(["tick"]);
  }, 20_000);

  it("rejects a shard count that is not a whole number from 1 to 64", () => {
    for (const shards of [0, -1, 1.5, 65]) {
      expect(() => defineRunmill(registry, { queues: { bad: { shards } } })).toThrow(/shards/);
    }
    expect(() => defineRunmill(registry, { queues: { fine: { shards: 64 } } })).not.toThrow();
  });
});
