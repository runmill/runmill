/**
 * A batch that cannot reach a parent which is already parked.
 *
 * The companion case to `batch-notify-latch.test.ts`, and the one that fix does
 * not cover. There the parent had no waitpoint entry yet, so the pushes were
 * answered honestly ("nothing was waiting") and the repair was for the parent
 * to read the batch on its way into the park. Here the entry exists, the parent
 * is parked on it, and the pushes are not answered at all: the transport to the
 * parent's object is down, `retryDOCall` exhausts on every attempt, and the
 * batch learns nothing about the parent from any of them.
 *
 * Under a fixed budget that was a strand. Eight failed hops spent the budget,
 * the batch recorded itself notified, and the only mechanism left was the pull
 * at the park, which had already run: this parent parked before the batch ever
 * settled, and a batch wait carries no timeout, so nothing would re-kick it.
 * The workflow stopped forever over a transport blip that healed a second
 * later.
 *
 * So the ladder no longer ends on a count. It ends on an answer from the parent
 * (terminal, or an object that holds no state at all) or on the parent taking
 * the completion itself, and until one of those arrives it keeps pushing at the
 * ceiling. These tests hold it to that: eight is not special any more, and the
 * wake still lands once the transport comes back, with nothing outside the
 * engine touching either object.
 */
import { env } from "cloudflare:test";
import superjson from "superjson";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  batchDOName,
  chaosFaults,
  newBatchId,
  newRunId,
  queueDOName,
  runDOName,
  setChaosInjector,
  tokenDOName,
  type BatchId,
  type BatchMemberSpec,
  type BatchProgress,
  type RunId,
  type RunSnapshot,
} from "../src/index";

declare module "cloudflare:test" {
  interface ProvidedEnv {
    RUNMILL_BATCH_NOTIFY: DurableObjectNamespace;
  }
}

interface QueueStub {
  enqueue(item: {
    env: string;
    queue: string;
    taskId: string;
    payload: string;
  }): Promise<{ runId: RunId }>;
}

interface RunStub {
  getState(): Promise<RunSnapshot>;
  children(): Promise<Array<{ runId: RunId; taskId: string; waited: boolean }>>;
}

interface TokenStub {
  completeTokenById(args: { env: string; key: string; resultJson: string }): Promise<boolean>;
}

interface BatchStub {
  appendBatchMembers(args: {
    env: string;
    batchId: BatchId;
    start: number;
    members: BatchMemberSpec[];
  }): Promise<{ appended: number }>;
  sealBatch(args: {
    env: string;
    batchId: BatchId;
    total: number;
    parent?: { env: string; runId: RunId; token: string };
    parentRunId?: RunId;
  }): Promise<BatchProgress>;
  batchProgress(args: { env: string; batchId: BatchId }): Promise<BatchProgress | undefined>;
}

let uniq = 0;
let testEnv = "";
beforeEach(() => {
  testEnv = `bnt${++uniq}`;
});
afterEach(() => {
  setChaosInjector(testEnv, undefined);
});

// Every test here runs in the namespace whose notify ceiling is 250ms, so the
// ladder that tops out at ten minutes in production can be watched climbing
// past the old budget and then delivering.
const ns = () => env.RUNMILL_BATCH_NOTIFY;
const stub = <T>(name: string) => ns().get(ns().idFromName(name)) as unknown as T;
const run = (runId: RunId) => stub<RunStub>(runDOName(testEnv, runId));
const token = (key: string) => stub<TokenStub>(tokenDOName(testEnv, key));
const batch = (batchId: BatchId) => stub<BatchStub>(batchDOName(testEnv, batchId));
const progressOf = (batchId: BatchId) =>
  batch(batchId).batchProgress({ env: testEnv, batchId });

async function waitFor<T>(fn: () => Promise<T>, pred: (v: T) => boolean, ms = 30_000): Promise<T> {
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
    if (Date.now() > deadline) {
      throw new Error(`waitFor timed out; last: ${JSON.stringify(last)}`);
    }
    await new Promise((r) => setTimeout(r, 40));
  }
}

describe("a batch whose parent is parked behind a broken transport", () => {
  it(
    "keeps pushing past the old budget and wakes the parent when the transport heals",
    { timeout: 60_000 },
    async () => {
      const tokens = [`bnt-a-${testEnv}`, `bnt-b-${testEnv}`];
      const { runId: parentId } = await stub<QueueStub>(
        queueDOName(testEnv, "batch-gate")
      ).enqueue({
        env: testEnv,
        queue: "batch-gate",
        taskId: "batch-gate",
        payload: superjson.stringify({ tokens }),
      });

      // The parent is genuinely parked before anything is broken: its `$spawn`
      // memoized, its `$batch:` entry exists, and it is waiting on it. That is
      // the whole difference from the late-entry case, and it is also what
      // makes the pull at the park useless here, because the park already
      // happened.
      const parked = await waitFor(
        () => run(parentId).getState(),
        (s) =>
          s.status === "waiting" && s.steps.some((e) => e.tokenId?.startsWith("$batch:") === true)
      );
      const batchId = parked.steps
        .find((e) => e.tokenId?.startsWith("$batch:") === true)!
        .tokenId!.slice("$batch:".length) as BatchId;

      // Every member is placed and parked on its own token, so the batch is
      // waiting on the tokens below rather than on its create march.
      const kids = await waitFor(() => run(parentId).children(), (c) => c.length === tokens.length);
      for (const kid of kids) {
        await waitFor(() => run(kid.runId).getState(), (s) => s.status === "waiting");
      }

      // Break the transport to the parent's object and nothing else. Named by
      // target rather than by role, because the token objects below push the
      // same `completeWaitpoint` method at the children and those hops have to
      // keep working: the point of this test is a healthy batch that finishes
      // normally and then cannot reach a healthy parent.
      setChaosInjector(testEnv, {
        seed: 4302,
        rate: 1,
        modes: ["before"],
        targets: [runDOName(testEnv, parentId)],
        methods: ["completeWaitpoint"],
      });

      for (const key of tokens) {
        expect(
          await token(key).completeTokenById({
            env: testEnv,
            key,
            resultJson: superjson.stringify({ ok: true }),
          })
        ).toBe(true);
      }

      // The batch reaches its total the ordinary way and starts pushing.
      const done = await waitFor(() => progressOf(batchId), (p) => p?.done === true);
      expect(done!.settled).toBe(tokens.length);

      // Past the old budget of eight, on the batch's own alarm, with nobody
      // nudging it. Every one of those attempts was a transport failure rather
      // than an answer, so none of them is grounds for giving up.
      const climbing = await waitFor(() => progressOf(batchId), (p) => (p?.notifyAttempts ?? 0) >= 12);
      expect(climbing!.notified).toBe(false);
      expect((await run(parentId).getState()).status).toBe("waiting");

      const dropped = chaosFaults(testEnv).filter((f) => f.method === "completeWaitpoint");
      expect(dropped.length).toBeGreaterThanOrEqual(12);
      expect(dropped.every((f) => f.target === runDOName(testEnv, parentId))).toBe(true);

      // Heal the transport. Nothing touches the batch or the parent from here:
      // the next rung of the ladder is what delivers.
      setChaosInjector(testEnv, undefined);

      const woken = await waitFor(() => run(parentId).getState(), (s) => s.status === "completed");
      expect(superjson.parse(woken.output!)).toEqual({
        total: tokens.length,
        canceled: 0,
      });
      const closed = await waitFor(() => progressOf(batchId), (p) => p?.notified === true);
      expect(closed!.done).toBe(true);
    }
  );

  it("stops pushing at a parent whose object holds no state", async () => {
    // Retention deletes a parent's object on its own schedule, and an id that
    // was never started looks exactly the same from here: `getState` throws
    // rather than answering. An unbounded ladder has to treat that as an
    // answer, or a pruned parent would be polled at the ceiling until the
    // batch's own retention caught up with it.
    //
    // The decision is that a parent with no state is terminal-unreachable and
    // the batch latches. Nothing can park on that token again, so there is no
    // wake left to protect, and the difference from a transport failure is that
    // this one is a reply: the object answered, and what it said is that there
    // is nothing there.
    const parentId = newRunId();
    const batchId = newBatchId();
    const b = batch(batchId);
    await b.appendBatchMembers({ env: testEnv, batchId, start: 0, members: [] });
    const sealed = await b.sealBatch({
      env: testEnv,
      batchId,
      total: 0,
      parent: { env: testEnv, runId: parentId, token: `$batch:${batchId}` },
      parentRunId: parentId,
    });
    expect(sealed.done).toBe(true);
    // Latched on the first attempt, not on the twelfth: the miss is decided by
    // what the parent's object said, so there is nothing to climb.
    expect(sealed.notified).toBe(true);
    expect(sealed.notifyAttempts).toBe(1);
  });
});
