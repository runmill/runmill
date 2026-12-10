/**
 * A release that lands after its run was already woken and put back in line.
 *
 * A run that parks gives its slot back with `release`, inside a retry. A copy
 * whose first attempt landed and whose reply was lost arrives again, and in
 * the gap the run's token can complete: the run wakes, asks its queue for a
 * slot, finds the lane full, and its item goes back in line as `pending`.
 * The late copy used to park that item. Nothing dispatches a parked item that
 * has no resume time, the run had already consumed its wake, and it waited
 * forever. The copy is delivered by hand here so the interleaving is exact.
 */
import { env } from "cloudflare:test";
import superjson from "superjson";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  queueDOName,
  runDOName,
  tokenDOName,
  type QueueStats,
  type RunId,
  type RunSnapshot,
} from "../src/index";
import { counters, slotHold } from "./fixtures/worker";

declare module "cloudflare:test" {
  interface ProvidedEnv {
    RUNMILL_LOST: DurableObjectNamespace;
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
  release(
    runId: RunId,
    resumeAt?: number,
    pendingVersion?: boolean
  ): Promise<{ tracked: boolean; pendingVersion: boolean }>;
}

interface RunStub {
  getState(): Promise<RunSnapshot>;
}

interface TokenStub {
  completeTokenById(args: { env: string; key: string; resultJson: string }): Promise<boolean>;
}

let uniq = 0;
let testEnv = "";
beforeEach(() => {
  testEnv = `late${++uniq}`;
  slotHold.release = undefined;
});
afterEach(() => {
  slotHold.release?.();
});

// A twelve second lease, so nothing here is rescued by the lease watchdog
// inside the window the test waits.
const ns = () => env.RUNMILL_LOST;
const stub = <T>(name: string) => ns().get(ns().idFromName(name)) as unknown as T;
const payload = (v: unknown) => superjson.stringify(v);
const queue = () => stub<QueueStub>(queueDOName(testEnv, "solo"));
const runStub = (runId: RunId) => stub<RunStub>(runDOName(testEnv, runId));

async function waitFor<T>(fn: () => Promise<T>, pred: (v: T) => boolean, ms = 20_000): Promise<T> {
  const deadline = Date.now() + ms;
  let last: unknown;
  for (;;) {
    try {
      const value = await fn();
      last = value;
      if (pred(value)) return value;
    } catch (err) {
      last = err instanceof Error ? err.message : String(err);
    }
    if (Date.now() > deadline) throw new Error(`waitFor timed out; last: ${JSON.stringify(last)}`);
    await new Promise((r) => setTimeout(r, 25));
  }
}

describe("a late release after a denied wake", () => {
  it("leaves the item in line, and the run completes", { timeout: 60_000 }, async () => {
    const token = `tok-${testEnv}`;
    const { runId } = await queue().enqueue({
      env: testEnv,
      queue: "solo",
      taskId: "gate",
      payload: payload({ token }),
    });
    await waitFor(async () => (await runStub(runId).getState()).status, (s) => s === "waiting");

    // Hold the single slot, then wake the gate into the full lane.
    const holdsBefore = counters["hold-slot.runs"] ?? 0;
    await queue().enqueue({ env: testEnv, queue: "solo", taskId: "hold-slot", payload: payload(null) });
    await waitFor(async () => counters["hold-slot.runs"] ?? 0, (n) => n > holdsBefore);
    expect(
      await stub<TokenStub>(tokenDOName(testEnv, token)).completeTokenById({
        env: testEnv,
        key: token,
        resultJson: payload({ ok: true }),
      })
    ).toBe(true);
    await waitFor(async () => await queue().stats(), (s) => s.pending === 1 && s.executing === 1);

    // The duplicate of the gate's park-time release arrives now.
    const reply = await queue().release(runId, undefined, false);
    expect(reply.tracked).toBe(true);
    const after = await queue().stats();
    expect(after.pending).toBe(1);
    expect(after.parked).toBe(0);

    // The slot frees and the line hands it to the gate.
    slotHold.release?.();
    const done = await waitFor(
      async () => await runStub(runId).getState(),
      (s) => s.status === "completed",
      10_000
    );
    expect(done.output).toBe(payload(`gated:${token}`));
    await waitFor(
      async () => await queue().stats(),
      (s) => s.executing === 0 && s.pending === 0 && s.parked === 0
    );
  });

  it("still parks an item that is executing or already parked", { timeout: 30_000 }, async () => {
    const token = `tok-${testEnv}`;
    const { runId } = await queue().enqueue({
      env: testEnv,
      queue: "solo",
      taskId: "gate",
      payload: payload({ token }),
    });
    await waitFor(async () => (await runStub(runId).getState()).status, (s) => s === "waiting");
    await waitFor(async () => await queue().stats(), (s) => s.parked === 1);
    // A repeat on a parked item re-parks it, and a `pending-version` release
    // is confirmed: the run's own re-release path depends on both.
    expect(await queue().release(runId, undefined, true)).toEqual({ tracked: true, pendingVersion: true });
    expect((await queue().stats()).parked).toBe(1);
  });
});
