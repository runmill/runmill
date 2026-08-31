/**
 * Task, queue, and schedule definitions for the deployed bench fixture.
 *
 * This app exists to be deployed to Cloudflare and measured over HTTPS. Every
 * definition here is shaped by one question: what number is it isolating?
 *
 * The comparison that matters most is `bench-noop` against `bench-noop-shard`.
 * They run identical bodies and differ only in the queue they sit on, one
 * unsharded and one with eight shards, so the difference between their curves
 * is the queue object's own serialization and nothing else. Anything that
 * would show up in both (task body cost, index writes, request overhead) is
 * common mode and cancels out.
 *
 * Task bodies are as close to empty as the engine allows. A bench that spends
 * its time inside user code measures user code.
 */
import {
  batch,
  metadata,
  queue,
  schedule,
  task,
  wait,
  type RunmillConfig,
} from "runmill";
import { webhook } from "runmill/alerts";

/**
 * Unsharded. One Durable Object accepts every enqueue and admits every run on
 * this queue, so it is the single-object ceiling under its own name.
 */
export const flatQueue = queue({ name: "bench-flat", concurrency: 200 });

/**
 * The same queue with eight shards. Concurrency is a per-lane budget, so it is
 * left equal to the flat queue rather than multiplied: the variable under test
 * is how many objects share the enqueue and admit work, not how many runs are
 * allowed to execute at once.
 */
export const shardQueue = queue({ name: "bench-shard8", concurrency: 200, shards: 8 });

/** Batch children land here, away from the queues under trigger load. */
export const batchQueue = queue({ name: "bench-batch", concurrency: 200, shards: 8 });

/**
 * Deliberately narrow. Work aimed here backs up instead of completing, which
 * is how the bulk campaign gets two thousand genuinely mid-flight runs to
 * cancel rather than two thousand runs that finished before it could ask.
 */
export const slowQueue = queue({ name: "bench-slow", concurrency: 4 });

/** Soak traffic, kept off every queue whose numbers are being recorded. */
export const soakQueue = queue({ name: "bench-soak", concurrency: 20, shards: 2 });

/**
 * The trigger-flood subject. No steps, no waits, no allocation worth naming:
 * the run exists to be created, admitted, executed, and marked terminal, so
 * what the flood measures is the engine's own path and not a task body.
 */
export const noop = task({
  id: "bench-noop",
  queue: flatQueue,
  retry: { maxAttempts: 1 },
  run: async (payload: { n: number }) => payload.n,
});

/** Byte-identical to `noop`, on the eight-shard queue. */
export const noopShard = task({
  id: "bench-noop-shard",
  queue: shardQueue,
  retry: { maxAttempts: 1 },
  run: async (payload: { n: number }) => payload.n,
});

/**
 * One step and a payload of a few hundred bytes, which is what a real trigger
 * looks like. Compared against `bench-noop` it prices a step's storage write
 * and a payload that does not fit in a machine word.
 */
export const small = task({
  id: "bench-small",
  queue: flatQueue,
  retry: { maxAttempts: 1 },
  run: async (payload: { n: number; label: string; blob: string }, { step }) => {
    const seen = await step.do("read", () => payload.blob.length);
    return { n: payload.n, seen, label: payload.label };
  },
});

/**
 * Batch member. Never retries and never fails, so a batch's settle count is a
 * clean function of how fast the engine can create and drain members, with no
 * retry backoff smeared through the timing.
 */
export const child = task({
  id: "bench-child",
  queue: batchQueue,
  retry: { maxAttempts: 1 },
  run: async (payload: { i: number; group: string }) => payload.i,
});

/**
 * A `batchTriggerAndWait` parent, instrumented for the two numbers the tree
 * scenario wants.
 *
 * `wakes` is appended once per execution of this body. The engine replays a
 * task from the top on every wake, so the length of that list is the number of
 * times this run was woken: one for the initial start, and one more for the
 * batch's notify. A third entry would mean the parent was woken more than once
 * for a single batch, which is the failure this scenario is looking for.
 *
 * `wokeAt` is stamped the instant the await returns, so the driver can measure
 * it against the last child's `finishedAt` and get settle-to-wake latency
 * without trusting any clock but the Worker's.
 */
export const treeParent = task({
  id: "bench-tree-parent",
  queue: flatQueue,
  retry: { maxAttempts: 1 },
  run: async (payload: { size: number; group: string }) => {
    metadata.append("wakes", String(Date.now()));
    const members = Array.from({ length: payload.size }, (_, i) =>
      child.with({ i, group: payload.group })
    );
    const started = Date.now();
    const result = await batch.triggerAndWait(members);
    const woke = Date.now();
    metadata.set("wokeAt", String(woke));
    metadata.set("awaitedMs", String(woke - started));
    metadata.set("batchId", result.batchId);
    return {
      batchId: result.batchId,
      total: result.total,
      succeeded: result.succeeded,
      failed: result.failed,
      canceled: result.canceled,
    };
  },
});

/**
 * Parks for long enough that nothing finishes on its own during the bulk
 * campaign. Four of these execute and park on the timer while the rest sit
 * pending behind the narrow queue, which gives the cancel a mix of both
 * states rather than a uniform backlog.
 */
export const slowPark = task({
  id: "bench-slow-park",
  queue: slowQueue,
  retry: { maxAttempts: 1 },
  run: async (payload: { n: number }) => {
    await wait.for("30m");
    return payload.n;
  },
});

/** Parks on a token so the soak has waitpoints to complete. */
export const tokenWait = task({
  id: "bench-token",
  queue: soakQueue,
  retry: { maxAttempts: 1 },
  run: async (payload: { label: string }) => {
    const token = await wait.createToken({ timeout: "2h" });
    metadata.set("tokenId", token.id);
    const decision = await wait.forToken<{ ok: boolean }>(token);
    return { label: payload.label, ok: decision.ok };
  },
});

/**
 * Round-trips a value large enough to cross the spill threshold, as a payload
 * on the way in and as an output on the way out, so one run exercises both R2
 * write paths and both read paths.
 */
export const spill = task({
  id: "bench-spill",
  queue: soakQueue,
  retry: { maxAttempts: 1 },
  run: async (payload: { blob: string }, { step }) => {
    const size = await step.do("measure", () => payload.blob.length);
    return { size, echo: payload.blob };
  },
});

/** Soak background traffic. */
export const soakWork = task({
  id: "bench-soak",
  queue: soakQueue,
  retry: { maxAttempts: 1 },
  run: async (payload: { n: number }, { step }) => step.do("touch", () => payload.n),
});

/** Ticks often enough that a twenty minute soak sees a useful number of fires. */
export const tick = schedule({
  id: "bench-tick",
  every: "1m",
  run: async ({ scheduledAt }) => scheduledAt.toISOString(),
});

export const allTasks = [
  noop,
  noopShard,
  small,
  child,
  treeParent,
  slowPark,
  tokenWait,
  spill,
  soakWork,
  tick,
];

export const allQueues = [flatQueue, shardQueue, batchQueue, slowQueue, soakQueue];

/**
 * Everything is left at its shipped default: four index shards, one hour
 * buckets, one hundred batch members created per tick, one hundred bulk
 * targets acted per tick, eight index targets resolved per tick. The point of
 * the round is to find out what the defaults actually do, so tuning them here
 * would measure a configuration nobody runs.
 */
export function benchConfig(opts: { spillTo?: string } = {}): RunmillConfig {
  return {
    tasks: allTasks,
    queues: allQueues,
    retention: { completedRuns: "14d", failedRuns: "60d" },
    ...(opts.spillTo ? { payloads: { spillTo: opts.spillTo } } : {}),
    alerts: {
      channels: {
        sink: webhook({ url: { secret: "RUNMILL_ALERT_WEBHOOK" } }),
      },
      rules: [
        { on: "run.failed", channels: ["sink"], throttle: "5m" },
        // The narrow queue is the one guaranteed to build a backlog, so it is
        // the only place a depth alert can be observed on purpose rather than
        // by accident.
        { on: "queue.depth", channels: ["sink"], queue: "bench-slow", threshold: 500 },
      ],
    },
  };
}
