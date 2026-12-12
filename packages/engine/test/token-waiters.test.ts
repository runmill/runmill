/**
 * More than one run waiting on one token id.
 *
 * Token ids are stable, so several runs can wait on the same one: a replay of
 * a run parked on a token parks on the same id, and a task that names its
 * tokens after an entity parks on the same id every time it runs. The token
 * object used to remember a single run, the last to register, so:
 *
 * - With two runs parked at once, a completion went only to the later one and
 *   the earlier one waited forever. The chaos campaign found this at rate 0
 *   (seed 3407 with the dynamic schedule actions weighted): a `cx-gate` run
 *   bulk-replayed twice, three runs parked on its token, and only the last
 *   replay resumed.
 * - With the remembered run already past its wait, a completion meant for a
 *   later run that had not registered yet went to the earlier run, was
 *   refused, and was thrown away, so the later run waited forever too.
 *
 * Now every run that registers is remembered until a completion reaches it,
 * a completion goes to every one still waiting, and a completion that none of
 * them takes is held for a run created before it that has not parked yet.
 */
import { env } from "cloudflare:test";
import superjson from "superjson";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  chaosFaults,
  runDOName,
  setChaosInjector,
  tokenDirDOName,
  tokenDOName,
  type RunId,
  type RunSnapshot,
  type WaitpointRow,
} from "../src/index";

declare module "cloudflare:test" {
  interface ProvidedEnv {
    RUNMILL: DurableObjectNamespace;
  }
}

interface RunStub {
  start(opts: { env: string; runId: RunId; taskId: string; payload: string }): Promise<RunSnapshot>;
  getState(): Promise<RunSnapshot>;
  cancel(): Promise<{ canceled: boolean }>;
  dropAlarm(): Promise<boolean>;
  resume(): Promise<void>;
}

interface TokenStub {
  completeTokenById(args: { env: string; key: string; resultJson: string }): Promise<boolean>;
  registerToken(args: {
    env: string;
    key: string;
    runId: RunId;
    waitKey?: string;
    createdAt?: number;
  }): Promise<{ buffered?: string }>;
}

interface DirectoryStub {
  getWaitpoint(args: { env: string; tokenId: string }): Promise<WaitpointRow | undefined>;
}

let uniq = 0;
let testEnv = "";
beforeEach(() => {
  testEnv = `waiters${++uniq}`;
});
afterEach(() => {
  setChaosInjector(testEnv, undefined);
});

const stub = <T>(name: string) => env.RUNMILL.get(env.RUNMILL.idFromName(name)) as unknown as T;
const runStub = (runId: RunId) => stub<RunStub>(runDOName(testEnv, runId));
const listed = (key: string) =>
  stub<DirectoryStub>(tokenDirDOName(testEnv)).getWaitpoint({ env: testEnv, tokenId: key });

const startGate = (runId: RunId, key: string): Promise<RunSnapshot> =>
  runStub(runId).start({
    env: testEnv,
    runId,
    taskId: "gate-echo",
    payload: superjson.stringify({ token: key }),
  });

const complete = (key: string, payload: unknown): Promise<boolean> =>
  stub<TokenStub>(tokenDOName(testEnv, key)).completeTokenById({
    env: testEnv,
    key,
    resultJson: superjson.stringify(payload),
  });

const output = (s: RunSnapshot) => (s.output === undefined ? undefined : superjson.parse(s.output));

async function waitFor<T>(fn: () => Promise<T>, pred: (v: T) => boolean, ms = 20_000): Promise<T> {
  const deadline = Date.now() + ms;
  let last: unknown;
  for (;;) {
    const value = await fn();
    last = value;
    if (pred(value)) return value;
    if (Date.now() > deadline) throw new Error(`waitFor timed out; last: ${JSON.stringify(last)}`);
    await new Promise((r) => setTimeout(r, 40));
  }
}

const settled = (s: RunSnapshot) => s.status !== "waiting" && s.status !== "running";

describe("runs parked on one token at the same time", () => {
  it("all resume from one completion", { timeout: 60_000 }, async () => {
    const key = "shared-gate";
    // The original and two replays of it, in the order the campaign made them.
    const ids = ["run_shared-original", "run_shared-replay-1", "run_shared-replay-2"] as RunId[];
    for (const id of ids) expect((await startGate(id, key)).status).toBe("waiting");

    expect(await complete(key, { note: "go" })).toBe(true);

    for (const id of ids) {
      const done = await waitFor(() => runStub(id).getState(), settled);
      expect(done.status, id).toBe("completed");
      expect(output(done), id).toEqual({ token: key, decision: { note: "go" } });
    }
    expect(await listed(key)).toBeUndefined();
  });
});

describe("a completion the registered run no longer needs", () => {
  it("reaches a later run whose registration had not landed yet", { timeout: 60_000 }, async () => {
    const key = "reused-gate";
    const first = "run_reused-first" as RunId;
    const later = "run_reused-later" as RunId;
    expect((await startGate(first, key)).status).toBe("waiting");
    expect(await complete(key, { note: "one" })).toBe(true);
    expect(output(await waitFor(() => runStub(first).getState(), settled))).toEqual({
      token: key,
      decision: { note: "one" },
    });

    // The later run parks on the same id, but every attempt of its
    // registration fails before it reaches the token object, and its retry is
    // held back, so the completion meant for it arrives first.
    setChaosInjector(testEnv, {
      seed: 1,
      rate: 1,
      methods: ["registerToken"],
      modes: ["before"],
      maxFaults: 3,
    });
    expect((await startGate(later, key)).status).toBe("waiting");
    expect(chaosFaults(testEnv)).toHaveLength(3);
    setChaosInjector(testEnv, undefined);
    const held = await runStub(later).dropAlarm();

    // The token object still names the first run, which is past its wait.
    // The completion is held rather than refused.
    expect(await complete(key, { note: "two" })).toBe(true);
    if (held) await runStub(later).resume();

    const done = await waitFor(() => runStub(later).getState(), settled);
    expect(done.status).toBe("completed");
    expect(output(done)).toEqual({ token: key, decision: { note: "two" } });
    // The first run keeps the result it had.
    expect(output(await runStub(first).getState())).toEqual({ token: key, decision: { note: "one" } });
  });

  it("is held when the registered run was canceled", { timeout: 60_000 }, async () => {
    const key = "canceled-gate";
    const canceled = "run_gate-canceled" as RunId;
    expect((await startGate(canceled, key)).status).toBe("waiting");
    await runStub(canceled).cancel();

    expect(await complete(key, { note: "after cancel" })).toBe(true);
    expect(await listed(key)).toMatchObject({ tokenId: key, state: "buffered" });
    expect((await runStub(canceled).getState()).status).toBe("canceled");

    // A replay of the canceled run made after the completion waits for its
    // own: the id has been used, and the completion came before it.
    const replay = await startGate("run_gate-canceled-replay" as RunId, key);
    expect(replay.status).toBe("waiting");
    expect(await complete(key, { note: "for the replay" })).toBe(true);
    const done = await waitFor(() => runStub("run_gate-canceled-replay" as RunId).getState(), settled);
    expect(output(done)).toEqual({ token: key, decision: { note: "for the replay" } });
  });

  it("is replaced by a later one on an id that has been used", async () => {
    const key = "held-first";
    const canceled = "run_held-first-canceled" as RunId;
    await startGate(canceled, key);
    await runStub(canceled).cancel();

    expect(await complete(key, { note: "first" })).toBe(true);
    // Any run that could take the first could take the second, and a run
    // created between them only the second.
    expect(await complete(key, { note: "second" })).toBe(true);
    const early = await stub<TokenStub>(tokenDOName(testEnv, key)).registerToken({
      env: testEnv,
      key,
      runId: "run_held-first-next" as RunId,
      waitKey: "k",
      createdAt: 0,
    });
    expect(early).toEqual({ buffered: superjson.stringify({ note: "second" }) });
  });

  it("is not replaced on an id no run has waited on", async () => {
    const key = "held-first-unused";
    expect(await complete(key, { note: "first" })).toBe(true);
    expect(await complete(key, { note: "second" })).toBe(false);
    const first = await stub<TokenStub>(tokenDOName(testEnv, key)).registerToken({
      env: testEnv,
      key,
      runId: "run_held-first-unused" as RunId,
      waitKey: "k",
    });
    expect(first).toEqual({ buffered: superjson.stringify({ note: "first" }) });
  });
});
