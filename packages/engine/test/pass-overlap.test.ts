/**
 * One pass at a time.
 *
 * `resume()` (the queue's dispatch and its stale-lease re-dispatch),
 * `completeWaitpoint()` (a token, a child, a batch), and the object's own alarm
 * each ask for a pass, and a Durable Object delivers new events while an
 * existing one is parked on a promise that is not a storage operation. A pass
 * that is slow, which under load means a pass whose cross-object calls are
 * being retried, is parked on exactly such a promise, and a pass inside a long
 * step is parked for as long as the step takes.
 *
 * The run object refuses a second pass while one is in flight, because the
 * second would run the first pass's current step again. The cost is that a
 * completion which lands mid-pass waits for that pass to yield: the executor
 * took its memo snapshot when the pass began, so it still reads the token as
 * pending, parks on it, and the settle notices the token is already done and
 * starts the pass the completion was owed. Nothing is lost and nothing runs
 * twice. These tests pin that contract, and the older one it keeps: a pass
 * that unwinds after the run settled cannot undo the terminal state.
 */
import { env } from "cloudflare:test";
import superjson from "superjson";
import { beforeEach, describe, expect, it } from "vitest";
import {
  queueDOName,
  runDOName,
  tokenDOName,
  type QueueStats,
  type RunId,
  type RunSnapshot,
} from "../src/index";
import { passHold } from "./fixtures/worker";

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
  resume(): Promise<void>;
}

interface TokenStub {
  completeTokenById(args: { env: string; key: string; resultJson: string }): Promise<boolean>;
}

let uniq = 0;
let testEnv = "";
beforeEach(() => {
  testEnv = `overlap${++uniq}`;
  passHold.holdPass = 0;
  passHold.passes = new Map();
  passHold.release = undefined;
  passHold.reached = undefined;
});

const stub = <T>(name: string) => env.RUNMILL.get(env.RUNMILL.idFromName(name)) as unknown as T;

/**
 * A run reads as waiting before its pass has released the queue slot, and a
 * resume that lands inside that window is refused as a duplicate. Wait for the
 * slot to park, which is the moment the pass has fully yielded.
 */
async function waitParked(queueName: string): Promise<void> {
  const deadline = Date.now() + 20_000;
  for (;;) {
    const stats = await stub<QueueStub>(queueDOName(testEnv, queueName)).stats();
    if (stats.parked === 1) return;
    if (Date.now() > deadline) throw new Error("queue item never parked");
    await new Promise((r) => setTimeout(r, 20));
  }
}
const queue = (name: string) => stub<QueueStub>(queueDOName(testEnv, name));
const run = (runId: RunId) => stub<RunStub>(runDOName(testEnv, runId));
const token = (key: string) => stub<TokenStub>(tokenDOName(testEnv, key));

async function waitFor(
  runId: RunId,
  ok: (snapshot: RunSnapshot) => boolean,
  what: string,
  timeoutMs = 20_000
): Promise<RunSnapshot> {
  const deadline = Date.now() + timeoutMs;
  let last: RunSnapshot | undefined;
  for (;;) {
    try {
      last = await run(runId).getState();
      if (ok(last)) return last;
    } catch {
      // Not dispatched yet.
    }
    if (Date.now() > deadline) {
      throw new Error(`${runId} never reached ${what}; last status was ${last?.status}`);
    }
    await new Promise((r) => setTimeout(r, 20));
  }
}

describe("a pass that outlives the run it belongs to", () => {
  it("cannot put a settled run back into waiting", async () => {
    const key = "tok-overlap";
    const { runId } = await queue("overlap-q").enqueue({
      env: testEnv,
      queue: "overlap-q",
      taskId: "gate-hold",
      payload: superjson.stringify({ token: key }),
    });
    const parked = await waitFor(runId, (s) => s.status === "waiting", "waiting on its token");
    expect(parked.finishedAt).toBeUndefined();
    await waitParked("overlap-q");

    // Hold the next pass inside the task body, before it reads the token. This
    // is the stale pass: its memo snapshot says the token is still pending.
    let reached: () => void;
    const atHold = new Promise<void>((r) => (reached = r));
    let open: () => void;
    passHold.holdPass = 2;
    passHold.reached = () => reached();
    passHold.release = new Promise<void>((r) => (open = r));

    // What the queue's stale-lease watchdog does to a run it thinks is stuck.
    const stale = run(runId).resume();
    await atHold;

    // Meanwhile the token completes. The completion is recorded, but the pass
    // it would start is refused while the held pass is still inside the body.
    await token(key).completeTokenById({
      env: testEnv,
      key,
      resultJson: superjson.stringify({ ok: true }),
    });
    await new Promise((r) => setTimeout(r, 200));
    const during = await run(runId).getState();
    expect(during.status).not.toBe("completed");
    expect(during.finishedAt).toBeUndefined();
    expect(passHold.passes.get(runId)).toBe(2);

    // Let the held pass finish. It parks on the token its snapshot still calls
    // pending, the settle sees the token is already done, and the run gets
    // the pass it was owed.
    open!();
    await stale;
    const settled = await waitFor(runId, (s) => s.status === "completed", "completed");
    expect(settled.finishedAt).toBeDefined();
    expect(superjson.parse(settled.output!)).toBe(`held:${key}`);
    expect(passHold.passes.get(runId)).toBe(3);

    // A late resume for a settled run changes nothing: no new pass, no
    // non-terminal status carrying a terminal finish stamp.
    await run(runId).resume();
    const after = await run(runId).getState();
    expect(after.status).toBe("completed");
    expect(after.finishedAt).toBe(settled.finishedAt);
    expect(passHold.passes.get(runId)).toBe(3);
  });

  it("cannot put a settled batch parent back into waiting", async () => {
    // The shape the chaos harness caught: a `batchTriggerAndWait` parent parked
    // on `$batch:<id>`, re-dispatched by the queue's stale-lease watchdog while
    // its batch was settling, and left reporting "waiting" with a finishedAt.
    const tokens = ["tok-batch-a", "tok-batch-b"];
    const { runId } = await queue("overlap-batch").enqueue({
      env: testEnv,
      queue: "overlap-batch",
      taskId: "batch-gate-hold",
      payload: superjson.stringify({ tokens }),
    });
    await waitFor(runId, (s) => s.status === "waiting", "waiting on its batch");
    await waitParked("overlap-batch");

    let reached: () => void;
    const atHold = new Promise<void>((r) => (reached = r));
    let open: () => void;
    passHold.holdPass = 2;
    passHold.reached = () => reached();
    passHold.release = new Promise<void>((r) => (open = r));

    const stale = run(runId).resume();
    await atHold;

    for (const key of tokens) {
      await token(key).completeTokenById({
        env: testEnv,
        key,
        resultJson: superjson.stringify({ ok: true }),
      });
    }
    await new Promise((r) => setTimeout(r, 200));
    const during = await run(runId).getState();
    expect(during.status).not.toBe("completed");

    open!();
    await stale;
    const settled = await waitFor(runId, (s) => s.status === "completed", "completed");
    expect(superjson.parse(settled.output!)).toEqual({ total: 2, succeeded: 2 });

    await run(runId).resume();
    const after = await run(runId).getState();
    expect(after.status).toBe("completed");
    expect(after.finishedAt).toBe(settled.finishedAt);
  });
});
