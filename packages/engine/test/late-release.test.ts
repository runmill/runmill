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
import { env, runInDurableObject } from "cloudflare:test";
import superjson from "superjson";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  chaosFaults,
  queueDOName,
  runDOName,
  setChaosInjector,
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
  acquire(runId: RunId): Promise<boolean>;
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
  setChaosInjector(testEnv, undefined);
  slotHold.release?.();
});

/** The lease this namespace is configured with. */
const LEASE_MS = 12_000;
/** How long the gate's park-time release keeps its reply back. */
const RELEASE_TAIL_MS = 4_000;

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

describe("a slot granted to a run that woke itself", () => {
  it("starts a new lease", { timeout: 30_000 }, async () => {
    const token = `tok-${testEnv}`;
    const { runId } = await queue().enqueue({
      env: testEnv,
      queue: "solo",
      taskId: "gate",
      payload: payload({ token }),
    });
    await waitFor(async () => (await runStub(runId).getState()).status, (s) => s === "waiting");
    await waitFor(async () => await queue().stats(), (s) => s.parked === 1);
    // The stamp from the admission that started the gate, made old. A lease
    // that old reads as expired to the next dispatch, which would kick a run
    // that had only just been given its slot.
    const leasedAt = (set?: number) =>
      runInDurableObject(queue() as unknown as DurableObjectStub, async (_i, state) => {
        if (set !== undefined) {
          state.storage.sql.exec(`UPDATE queue_item SET leased_at = ? WHERE run_id = ?`, set, runId);
        }
        const row = state.storage.sql
          .exec(`SELECT state, leased_at FROM queue_item WHERE run_id = ?`, runId)
          .toArray()[0];
        return { state: String(row?.state), leasedAt: Number(row?.leased_at) };
      });
    const old = Date.now() - 10 * LEASE_MS;
    expect((await leasedAt(old)).leasedAt).toBe(old);

    expect(await queue().acquire(runId)).toBe(true);
    const granted = await leasedAt();
    expect(granted.state).toBe("executing");
    expect(granted.leasedAt).toBeGreaterThan(old + 9 * LEASE_MS);

    // Let the gate finish so the item leaves the queue.
    await stub<TokenStub>(tokenDOName(testEnv, token)).completeTokenById({
      env: testEnv,
      key: token,
      resultJson: payload({ ok: true }),
    });
    await waitFor(async () => (await runStub(runId).getState()).status, (s) => s === "completed");
  });
});

describe("a run reset after it was handed a completion and before it applied it", () => {
  it("comes back and takes the completion again", { timeout: 60_000 }, async () => {
    const token = `tok-${testEnv}`;
    const tokenObj = stub<TokenStub>(tokenDOName(testEnv, token));
    // The completion is there before the gate parks, so the gate is handed it
    // as it registers.
    expect(
      await tokenObj.completeTokenById({ env: testEnv, key: token, resultJson: payload({ ok: true }) })
    ).toBe(true);
    // The park-time release lands and holds its reply back, which keeps the
    // pass between being handed the completion and applying it.
    setChaosInjector(testEnv, {
      seed: 11,
      rate: 1,
      methods: ["release"],
      targets: [queueDOName(testEnv, "solo")],
      modes: ["delay-after"],
      delayMs: RELEASE_TAIL_MS,
      maxFaults: 1,
    });
    const { runId } = await queue().enqueue({
      env: testEnv,
      queue: "solo",
      taskId: "gate",
      payload: payload({ token }),
    });
    await waitFor(async () => await queue().stats(), (s) => s.parked === 1);
    expect(chaosFaults(testEnv).map((f) => `${f.method}:${f.mode}`)).toEqual(["release:delay-after"]);
    // The object goes away with the pass still waiting on that reply. Its
    // item is parked, and the wait it parked on has no timeout.
    await runInDurableObject(runStub(runId) as unknown as DurableObjectStub, async (_i, state) => {
      state.abort("reset in the park");
    }).catch(() => undefined);

    const done = await waitFor(
      async () => await runStub(runId).getState(),
      (s) => s.status === "completed",
      LEASE_MS + 10_000
    );
    expect(done.output).toBe(payload(`gated:${token}`));
    await waitFor(
      async () => await queue().stats(),
      (s) => s.executing === 0 && s.pending === 0 && s.parked === 0
    );
  });
});

describe("a resume admitted while the run's last pass is still releasing", () => {
  /**
   * The gate parks and its release lands, but the reply is held back, so the
   * pass that parked is still in flight. In that window the gate's token
   * completes into a full lane (the wake is denied and the item waits in
   * line), the slot frees, and the queue admits the gate and resumes it. The
   * pass in flight used to turn that resume away and ask for nothing after
   * it, and the lost-dispatch sweep then found the lease noted and took the
   * dispatch as landed, so only the lease timeout brought the gate back.
   */
  async function admitDuringReleaseTail(
    opts: { loseResume?: boolean } = {}
  ): Promise<{ runId: RunId; token: string; landedAt: number }> {
    setChaosInjector(
      testEnv,
      opts.loseResume
        ? {
            // Seed 42 draws `delay-after` for the release and then `before`
            // for each of the three attempts at the admission's resume, so
            // that dispatch never arrives at all.
            seed: 42,
            rate: 1,
            methods: ["release", "resume"],
            modes: ["delay-after", "before"],
            delayMs: RELEASE_TAIL_MS,
            maxFaults: 4,
          }
        : {
            seed: 11,
            rate: 1,
            methods: ["release"],
            targets: [queueDOName(testEnv, "solo")],
            modes: ["delay-after"],
            delayMs: RELEASE_TAIL_MS,
            maxFaults: 1,
          }
    );
    const token = `tok-${testEnv}`;
    const { runId } = await queue().enqueue({
      env: testEnv,
      queue: "solo",
      taskId: "gate",
      payload: payload({ token }),
    });
    // The release landed; its reply is still on the way back.
    await waitFor(async () => await queue().stats(), (s) => s.parked === 1);
    const landedAt = Date.now();
    expect(chaosFaults(testEnv).map((f) => `${f.method}:${f.mode}`)).toEqual(["release:delay-after"]);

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
    slotHold.release?.();
    // The line hands the slot to the gate.
    await waitFor(async () => await queue().stats(), (s) => s.pending === 0 && s.executing === 1);
    // All of that happened inside the release's tail, or the test proves
    // nothing: the resume reached a pass that was still finishing its park.
    expect(Date.now() - landedAt).toBeLessThan(RELEASE_TAIL_MS - 500);
    expect((await runStub(runId).getState()).status).toBe("waiting");
    return { runId, token, landedAt };
  }

  it("runs the gate once that pass yields, not a lease later", { timeout: 60_000 }, async () => {
    const { runId, token, landedAt } = await admitDuringReleaseTail();
    const done = await waitFor(
      async () => await runStub(runId).getState(),
      (s) => s.status === "completed",
      LEASE_MS + 10_000
    );
    expect(done.output).toBe(payload(`gated:${token}`));
    // Back once the release's reply arrived, well before a lease after the
    // admission, which is when the stale-lease sweep would have re-kicked it.
    expect(Date.now() - landedAt).toBeLessThan(RELEASE_TAIL_MS + LEASE_MS / 4);
    await waitFor(
      async () => await queue().stats(),
      (s) => s.executing === 0 && s.pending === 0 && s.parked === 0
    );
  });

  it("still runs the gate when a late copy of that release parks its admitted item", { timeout: 60_000 }, async () => {
    const { runId, token } = await admitDuringReleaseTail();
    // The usual shape of a duplicate: the first attempt landed, its reply was
    // lost, and the retry arrives now. It parks the item the admission just
    // made executing, with no resume time, which neither the lease watchdog
    // nor the parked sweep looks at.
    const reply = await queue().release(runId, undefined, false);
    expect(reply.tracked).toBe(true);
    expect((await queue().stats()).parked).toBe(1);

    const done = await waitFor(
      async () => await runStub(runId).getState(),
      (s) => s.status === "completed",
      LEASE_MS + 5_000
    );
    expect(done.output).toBe(payload(`gated:${token}`));
    await waitFor(
      async () => await queue().stats(),
      (s) => s.executing === 0 && s.pending === 0 && s.parked === 0
    );
  });

  it("rescues the gate when the admission's resume is lost during that tail", { timeout: 60_000 }, async () => {
    // The lost-dispatch sweep asks the run whether a pass opened for the
    // admission. The pass in flight has already given its slot back, so it
    // is no answer, and the sweep's resume is kept for when it yields.
    const { runId, token, landedAt } = await admitDuringReleaseTail({ loseResume: true });
    const done = await waitFor(
      async () => await runStub(runId).getState(),
      (s) => s.status === "completed",
      LEASE_MS + 10_000
    );
    expect(chaosFaults(testEnv).map((f) => `${f.method}:${f.mode}`)).toEqual([
      "release:delay-after",
      "resume:before",
      "resume:before",
      "resume:before",
    ]);
    expect(done.output).toBe(payload(`gated:${token}`));
    expect(Date.now() - landedAt).toBeLessThan(RELEASE_TAIL_MS + LEASE_MS / 4);
  });
});
