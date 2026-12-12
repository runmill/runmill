/**
 * Call chains under the platform's subrequest depth limit.
 *
 * A backlog drains through nested calls: a run's `finish` reaches its queue,
 * the queue starts the next run from inside that call, and that run's pass
 * calls `finish` from inside the `start`. A parent awaiting its children one
 * at a time nests through each child's notify and its own next spawn, and a
 * task that triggers its successor nests through its `enqueue`. Cloudflare
 * refuses a call past its depth limit, and a refused `start` waited five
 * seconds for the lost-dispatch rescue.
 *
 * Local workerd does not count depth, so this namespace emulates it
 * (`fixtures/depth.ts`) and refuses past sixteen. Each test drives one of
 * those chains far past the limit and asserts that no call was refused, once
 * from a Worker request and once from a head two calls deeper, the deepest
 * head the engine starts a chain from without counting it (the alert hub
 * kicking a schedule, a cancel releasing a slot, an app registration waking
 * runs pinned to its version).
 */
import { env } from "cloudflare:test";
import superjson from "superjson";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { queueDOName, runDOName, type QueueStats, type RunId, type RunSnapshot } from "../src/index";
import { at, depth } from "./fixtures/depth";
import { meter } from "./meter";

/** Depths the tests start each chain from. */
const HEADS = [1, 3];

declare module "cloudflare:test" {
  interface ProvidedEnv {
    RUNMILL_CHAIN: DurableObjectNamespace;
  }
}

interface QueueStub {
  enqueueMany(args: {
    env: string;
    queue: string;
    items: Array<{ taskId: string; payload: string }>;
  }): Promise<unknown>;
  enqueue(
    item: { env: string; queue: string; taskId: string; payload: string },
    head?: object
  ): Promise<{ runId: RunId }>;
  pauseQueue(): Promise<QueueStats>;
  resumeQueue(head?: object): Promise<QueueStats>;
  stats(): Promise<QueueStats>;
}

let uniq = 0;
let testEnv = "";
let logged: string[] = [];
const originals = { warn: console.warn, error: console.error };
beforeEach(() => {
  testEnv = `chain${++uniq}`;
  logged = [];
  depth.reset();
  console.warn = (...args: unknown[]) => {
    logged.push(args.map(String).join(" "));
    originals.warn(...args);
  };
  console.error = (...args: unknown[]) => {
    logged.push(args.map(String).join(" "));
    originals.error(...args);
  };
});
afterEach(() => {
  console.warn = originals.warn;
  console.error = originals.error;
});

const ns = () => env.RUNMILL_CHAIN;
const queue = (name: string) => ns().get(ns().idFromName(queueDOName(testEnv, name))) as unknown as QueueStub;
const runStub = (runId: RunId) =>
  ns().get(ns().idFromName(runDOName(testEnv, runId))) as unknown as { getState(): Promise<RunSnapshot> };

async function waitFor<T>(fn: () => Promise<T>, pred: (v: T) => boolean, ms: number): Promise<T> {
  const deadline = Date.now() + ms;
  for (;;) {
    const value = await fn();
    if (pred(value)) return value;
    if (Date.now() > deadline) throw new Error(`condition not met: ${JSON.stringify(value)}`);
    await new Promise((r) => setTimeout(r, 20));
  }
}

/** What went wrong on the way, from the depth emulation and the engine's own logs. */
function trouble() {
  return {
    refused: depth.refused.reduce<Record<string, number>>((by, r) => {
      by[r.method] = (by[r.method] ?? 0) + 1;
      return by;
    }, {}),
    rescues: logged.filter((l) => /never landed|reached no pass|expired; re-dispatching/.test(l)).length,
    failedDispatches: logged.filter((l) => /dispatch of .* failed/.test(l)).length,
  };
}

const clean = { refused: {}, rescues: 0, failedDispatches: 0 };

/** Deepest call the emulation saw. */
const deepest = () => Math.max(0, ...depth.calls.map((c) => c.depth));

/**
 * Wait for `n` calls of `finish` to reach the named queue, read from the
 * emulation's record rather than asked of the objects. Under the newest-request
 * model a test's own polling call would lower the depth of the object it polls,
 * and the chain the test means to measure would look shallower than it is.
 */
function finishes(name: string, n: number) {
  const id = ns().idFromName(queueDOName(testEnv, name)).toString();
  return waitFor(
    async () => depth.calls.filter((c) => c.method === "finish" && c.obj === id).length,
    (seen) => seen >= n,
    120_000
  );
}

/**
 * Hold `runs` trivial runs on a paused queue, let them go, and wait for the
 * queue to empty. Reports the drain time, and the rows written and alarms set
 * by the queue object per run while it drained.
 */
async function drain(name: string, runs: number, head: number) {
  const q = queue(name);
  await q.pauseQueue();
  for (let at = 0; at < runs; at += 100) {
    await q.enqueueMany({
      env: testEnv,
      queue: name,
      items: Array.from({ length: Math.min(100, runs - at) }, (_, i) => ({
        taskId: "simple",
        payload: superjson.stringify({ n: at + i }),
      })),
    });
  }
  logged = [];
  depth.reset();
  meter.reset();
  const startedAt = Date.now();
  await q.resumeQueue(at(head));
  await finishes(name, runs);
  await waitFor(
    () => q.stats(),
    (s) => s.pending === 0 && s.executing === 0,
    120_000
  );
  const ms = Date.now() - startedAt;
  const rows = meter.rows(testEnv).filter((r) => r.role === "queue");
  return {
    ms,
    queueRowsPerRun: rows.filter((r) => r.kind !== "setAlarm").reduce((n, r) => n + r.written, 0) / runs,
    queueSetAlarmPerRun: rows.filter((r) => r.kind === "setAlarm").length / runs,
    deepest: deepest(),
  };
}

describe.each(HEADS)("from a head at depth %i", (head) => {
  describe("a backlog", () => {
    for (const [name, slots] of [
      ["chain-one", 1],
      ["chain-ten", 10],
      ["chain-fifty", 50],
    ] as const) {
      it(`drains ${slots} slot(s) wide without a call refused for depth`, { timeout: 180_000 }, async () => {
        const result = await drain(name, 200, head);
        console.log(head, name, JSON.stringify({ ...result, ...trouble() }));
        expect(trouble()).toEqual(clean);
        // One alarm per few runs a slot drains under backlog, never one a run.
        expect(result.queueSetAlarmPerRun).toBeLessThan(1.3);
      });
    }
  });

  describe("a parent awaiting its children one at a time", () => {
    async function serial(payload: { children: number; batches?: boolean; batchFirst?: number }) {
      const { runId } = await queue("chain-ten").enqueue(
        {
          env: testEnv,
          queue: "chain-ten",
          taskId: "serial-parent",
          payload: superjson.stringify(payload),
        },
        at(head)
      );
      await finishes("chain-ten", 1);
      return waitFor(
        () => runStub(runId).getState(),
        (s) => s.status === "completed" || s.status === "failed",
        120_000
      );
    }

    it("awaits forty children without a call refused for depth", { timeout: 180_000 }, async () => {
      const parent = await serial({ children: 40 });
      console.log(head, "serial children", JSON.stringify({ deepest: deepest(), ...trouble() }));
      expect(trouble()).toEqual(clean);
      expect(parent.status).toBe("completed");
      expect(superjson.parse(parent.output!)).toBe((39 * 40) / 2);
    });

    // The batch object enqueues its members from its own alarm, so each batch
    // starts a fresh chain and this case stays shallow whatever the count does.
    it("awaits fifteen batches without a call refused for depth", { timeout: 180_000 }, async () => {
      const parent = await serial({ children: 15, batches: true });
      console.log(head, "serial batches", JSON.stringify({ deepest: deepest(), ...trouble() }));
      expect(trouble()).toEqual(clean);
      expect(parent.status).toBe("completed");
      expect(superjson.parse(parent.output!)).toBe(14 * 15);
    });

    // Four members on a one-slot queue settle the batch at the bound, so the
    // parent wakes deep. The count has to come through the batch's wake for
    // the children after it to be handed to the alarm in time.
    it("awaits a batch and then forty children without a call refused for depth", { timeout: 180_000 }, async () => {
      const parent = await serial({ batchFirst: 4, children: 40 });
      console.log(head, "batch then children", JSON.stringify({ deepest: deepest(), ...trouble() }));
      expect(trouble()).toEqual(clean);
      expect(parent.status).toBe("completed");
      expect(superjson.parse(parent.output!)).toBe((39 * 40) / 2);
    });
  });

  describe("a task that triggers its successor without waiting", () => {
    it("runs forty generations without a call refused for depth", { timeout: 180_000 }, async () => {
      await queue("chain-relay").enqueue(
        {
          env: testEnv,
          queue: "chain-relay",
          taskId: "relay",
          payload: superjson.stringify({ n: 40 }),
        },
        at(head)
      );
      await finishes("chain-relay", 41);
      await waitFor(
        () => queue("chain-relay").stats(),
        (s) => s.pending === 0 && s.executing === 0,
        120_000
      );
      console.log(head, "relay", JSON.stringify({ deepest: deepest(), ...trouble() }));
      expect(trouble()).toEqual(clean);
    });
  });
});
