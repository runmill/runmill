/**
 * Workload the driver pumps at the engine over HTTP.
 *
 * Every call goes through `record`, which is the part that matters. A request
 * that returns writes a `confirmed` fact into the model; a request that never
 * returns writes a `lost` entry and nothing else. The kill lands in the middle
 * of a burst on purpose, so several requests per cycle end up in the second
 * category, and treating them as confirmed would invent lost runs that the
 * engine was never told about.
 *
 * The phases exist to steer where the kill lands. Each one leaves the engine
 * busy in a different way, so `killDuring("batch-creation")` is a kill during
 * the append loop rather than a kill that happens to catch one.
 */
import type { Api } from "./api";
import type { DriverModel, Expectation } from "./model";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export type Phase =
  | "steady"
  | "enqueue-burst"
  | "batch-creation"
  | "bulk-drain"
  | "parked-waits"
  | "child-settlement";

export const PHASES: Phase[] = [
  "enqueue-burst",
  "batch-creation",
  "child-settlement",
  "bulk-drain",
  "parked-waits",
];

/** Deterministic pseudo-random, so a cycle can be replayed from its seed. */
export function rng(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state * 1664525 + 1013904223) >>> 0;
    return state / 0x100000000;
  };
}

/**
 * Fire a trigger and record the outcome, including the outcome "never learned".
 * Returns the run id when there is one.
 */
export async function trigger(
  api: Api,
  model: DriverModel,
  taskId: string,
  payload: unknown,
  opts: {
    idempotencyKey?: string;
    tags?: string[];
    queue?: string;
    delay?: string;
    concurrencyKey?: string;
    expect?: Expectation;
  } = {}
): Promise<string | undefined> {
  const { expect = "terminal", ...triggerOpts } = opts;
  const res = await api.trigger(taskId, payload, triggerOpts, 15_000);
  if (!res.ok) {
    model.addLost(`trigger ${taskId}`, res.error);
    return undefined;
  }
  const { runId, deduplicated } = res.body;
  model.addRun(runId, taskId, expect, {
    idempotencyKey: triggerOpts.idempotencyKey,
    deduplicated,
    queue: triggerOpts.queue,
  });
  if (triggerOpts.idempotencyKey !== undefined) {
    model.addIdempotency(triggerOpts.idempotencyKey, runId);
  }
  return runId;
}

/** A steady mix of short work. Used to keep the engine busy between phases. */
export async function steady(
  api: Api,
  model: DriverModel,
  count: number,
  seed: number
): Promise<void> {
  const rand = rng(seed);
  const jobs: Array<Promise<unknown>> = [];
  for (let i = 0; i < count; i++) {
    const roll = rand();
    if (roll < 0.45) {
      // Idempotency keys go only on a task that always completes. The engine
      // releases a key when its run does not complete, so putting keys on a
      // failing task would make legitimate reuse look like a duplicate.
      const key = `idem-c${model.cycle}-${i}`;
      jobs.push(trigger(api, model, "dur-quick", { n: i }, { idempotencyKey: key, tags: ["dur"] }));
    } else if (roll < 0.65) {
      jobs.push(trigger(api, model, "dur-steps", { n: i, delayMs: 200 }));
    } else if (roll < 0.8) {
      jobs.push(trigger(api, model, "dur-flaky", { n: i }));
    } else if (roll < 0.9) {
      jobs.push(trigger(api, model, "dur-doomed", undefined));
    } else {
      jobs.push(
        trigger(api, model, "dur-sleep", { duration: "8s", n: i }, { expect: "wait-timer" })
      );
    }
  }
  await Promise.allSettled(jobs);
}

/**
 * Start a phase's load and return without waiting for it. The caller kills the
 * process while these promises are outstanding; `settle` collects whatever
 * they turned into afterwards.
 */
export function startPhase(
  api: Api,
  model: DriverModel,
  phase: Phase,
  seed: number
): Array<Promise<unknown>> {
  const rand = rng(seed);
  const jobs: Array<Promise<unknown>> = [];

  switch (phase) {
    case "steady": {
      for (let i = 0; i < 30; i++) {
        jobs.push(trigger(api, model, "dur-quick", { n: i }, { idempotencyKey: `burst-${model.cycle}-${i}` }));
      }
      break;
    }
    case "enqueue-burst": {
      // A wide, sustained enqueue so the kill lands between an accepted
      // request and its queue write.
      for (let i = 0; i < 120; i++) {
        const key = `burst-c${model.cycle}-${i}`;
        jobs.push(
          (async () => {
            await sleep(Math.floor(rand() * 4000));
            return trigger(api, model, "dur-quick", { n: i }, { idempotencyKey: key, tags: ["burst"] });
          })()
        );
      }
      break;
    }
    case "batch-creation": {
      // Large fire-and-forget batches. The SDK appends members in chunks and
      // then seals, so a kill inside this window can leave a batch appended
      // but unsealed, or sealed with members still uncreated.
      for (let b = 0; b < 3; b++) {
        const size = 400 + b * 200;
        jobs.push(
          (async () => {
            await sleep(b * 600);
            const res = await api.batchTrigger(
              "dur-child",
              Array.from({ length: size }, (_, i) => ({ i, group: `ff-c${model.cycle}-${b}` })),
              30_000
            );
            if (!res.ok) {
              model.addLost(`batch-trigger size=${size}`, res.error);
              return;
            }
            model.addBatch(res.body.batchId, {
              origin: "confirmed",
              total: res.body.total,
              kind: "fire-and-forget",
            });
          })()
        );
      }
      break;
    }
    case "child-settlement": {
      // batchTriggerAndWait parents. The kill lands while children are
      // settling, so only the batch object's own notify can wake the parent.
      for (let p = 0; p < 4; p++) {
        const size = 25 + p * 15;
        jobs.push(
          (async () => {
            await sleep(p * 300);
            const runId = await trigger(api, model, "dur-batch-parent", {
              size,
              group: `parent-c${model.cycle}-${p}`,
            });
            if (runId !== undefined) {
              model.note(`batch parent ${runId} awaits ${size} children`);
            }
          })()
        );
      }
      break;
    }
    case "bulk-drain": {
      jobs.push(
        (async () => {
          // Give the bulk something large to chew on, then kill mid-drain.
          const ids: string[] = [];
          const spawned = await Promise.allSettled(
            Array.from({ length: 60 }, (_, i) =>
              trigger(api, model, "dur-doomed", undefined, { tags: ["bulk-source"] })
            )
          );
          for (const r of spawned) {
            if (r.status === "fulfilled" && typeof r.value === "string") ids.push(r.value);
          }
          // Let them reach a terminal state so a replay has real sources.
          await sleep(4000);
          if (ids.length === 0) return;
          const res = await api.bulkStart({ kind: "replay", name: `dur-replay-c${model.cycle}`, runIds: ids });
          if (!res.ok) {
            model.addLost("bulk replay start", res.error);
            return;
          }
          model.addBulk(res.body.bulkId, {
            origin: "confirmed",
            kind: "replay",
            source: "selection",
            confirmed: true,
            targets: ids.length,
          });
          model.note(`bulk replay ${res.body.bulkId} over ${ids.length} runs`);
        })()
      );
      break;
    }
    case "parked-waits": {
      // Runs parked on tokens and timers when the process dies. Half the
      // tokens are completed after the restart, half stay open forever.
      for (let i = 0; i < 8; i++) {
        const closed = i % 2 === 0;
        jobs.push(
          trigger(
            api,
            model,
            "dur-token-wait",
            { label: `c${model.cycle}-${i}` },
            { expect: closed ? "wait-closed" : "wait-open" }
          )
        );
      }
      for (let i = 0; i < 6; i++) {
        jobs.push(
          trigger(api, model, "dur-sleep", { duration: "25s", n: i }, { expect: "wait-timer" })
        );
      }
      break;
    }
  }
  return jobs;
}

/** Wait for a phase's outstanding requests, swallowing whatever they became. */
export async function settle(jobs: Array<Promise<unknown>>): Promise<void> {
  await Promise.allSettled(jobs);
}

/**
 * Find the waitpoint token a parked run is sitting on. The token step carries
 * the id directly, which is sturdier than decoding the run's metadata.
 */
export async function tokenOf(api: Api, runId: string): Promise<string | undefined> {
  const res = await api.run(runId);
  if (!res.ok) return undefined;
  for (const step of res.body.run.steps ?? []) {
    if (step.kind === "token" && step.tokenId !== undefined) return step.tokenId;
  }
  const meta = res.body.run.metadata?.tokenId;
  if (meta === undefined) return undefined;
  try {
    return (JSON.parse(meta) as { json?: string }).json;
  } catch {
    return undefined;
  }
}
