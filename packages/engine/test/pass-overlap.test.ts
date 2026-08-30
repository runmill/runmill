/**
 * Two replay passes of one run can overlap.
 *
 * Nothing serializes them: `resume()` (the queue's dispatch and its stale-lease
 * re-dispatch), `completeWaitpoint()` (a token, a child, a batch), and the
 * object's own alarm each call `#replayPass` directly, and a Durable Object
 * delivers new events while an existing one is parked on a promise that is not
 * a storage operation. A pass that is slow, which under load means a pass whose
 * cross-object calls are being retried, is parked on exactly such a promise.
 *
 * The overlap matters because the executor takes its memo snapshot once, when
 * the pass starts (see `executeReplay`). A pass that started before a token was
 * completed keeps reading that token as pending for its whole life, however
 * long the other pass takes to finish the run. When it finally unwinds it
 * reports "suspended", and the status write behind that outcome must not undo
 * the terminal state the other pass already committed.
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

    // Meanwhile the token completes and the run settles for real.
    await token(key).completeTokenById({
      env: testEnv,
      key,
      resultJson: superjson.stringify({ ok: true }),
    });
    const settled = await waitFor(runId, (s) => s.status === "completed", "completed");
    expect(settled.finishedAt).toBeDefined();

    // Now let the stale pass finish. It suspends on the token its snapshot
    // still calls pending, and that outcome must be discarded.
    open!();
    await stale;

    const after = await run(runId).getState();
    expect(after.status).toBe("completed");
    expect(superjson.parse(after.output!)).toBe(`held:${key}`);
    // The signature of the resurrection this guards: a run reporting a
    // non-terminal status while carrying the finish stamp of a terminal one.
    expect(after.finishedAt).toBe(settled.finishedAt);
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
    const settled = await waitFor(runId, (s) => s.status === "completed", "completed");

    open!();
    await stale;

    const after = await run(runId).getState();
    expect(after.status).toBe("completed");
    expect(superjson.parse(after.output!)).toEqual({ total: 2, succeeded: 2 });
    expect(after.finishedAt).toBe(settled.finishedAt);
  });
});
