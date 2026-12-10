/**
 * A child or a batch that settles before the run awaiting it has written the
 * waitpoint entry its completion lands on.
 *
 * The parent creates that entry only once its spawn returns, and the spawn
 * can return late: the queue starts the child inside `enqueueMany` and does
 * more work before it replies, and a batch seal can be answered after its
 * members already ran. A completion that arrives in that gap found no entry,
 * was told nothing was waiting, and the child's notify duty took that answer
 * as discharged. The parent then parked on a token nobody would ever complete.
 *
 * The run now keeps such a completion and applies it when it parks on the
 * token. These tests open the gap on purpose with a `delay-after` fault: the
 * spawn call lands at once and its reply is held back, so the child finishes
 * while the parent is still waiting for that reply.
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
  type RunId,
  type RunSnapshot,
} from "../src/index";

declare module "cloudflare:test" {
  interface ProvidedEnv {
    RUNMILL: DurableObjectNamespace;
    RUNMILL_BATCH: DurableObjectNamespace;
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
  completeWaitpoint(
    tokenId: string,
    resultJson: string,
    opts?: { keepIfEarly?: boolean }
  ): Promise<boolean>;
}

interface TokenStub {
  completeTokenById(args: { env: string; key: string; resultJson: string }): Promise<boolean>;
}

let uniq = 0;
let testEnv = "";
beforeEach(() => {
  testEnv = `early${++uniq}`;
});
afterEach(() => {
  setChaosInjector(testEnv, undefined);
});

const stub = <T>(name: string, ns: DurableObjectNamespace = env.RUNMILL) =>
  ns.get(ns.idFromName(name)) as unknown as T;
const runStub = (runId: RunId, ns?: DurableObjectNamespace) =>
  stub<RunStub>(runDOName(testEnv, runId), ns);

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
    await new Promise((r) => setTimeout(r, 40));
  }
}

const terminal = (s: RunSnapshot) =>
  s.status === "completed" || s.status === "failed" || s.status === "canceled";

async function start(
  taskId: string,
  payload: unknown,
  ns: DurableObjectNamespace = env.RUNMILL
): Promise<RunId> {
  const { runId } = await stub<QueueStub>(queueDOName(testEnv, taskId), ns).enqueue({
    env: testEnv,
    queue: taskId,
    taskId,
    payload: superjson.stringify(payload),
  });
  return runId;
}

const keptRows = (runId: RunId, ns: DurableObjectNamespace = env.RUNMILL) =>
  runInDurableObject(runStub(runId, ns) as unknown as DurableObjectStub, async (_i, state) =>
    state.storage.sql
      .exec(`SELECT token_id, result FROM kept_completion ORDER BY token_id`)
      .toArray()
      .map((r) => ({ tokenId: String(r.token_id), result: String(r.result) }))
  );

describe("a child that settles before its parent registered the wait", () => {
  it("wakes the parent with the child's result", { timeout: 60_000 }, async () => {
    // The spawn lands at once and its reply is held for three seconds, which
    // is far longer than the child takes to run and report.
    setChaosInjector(testEnv, {
      seed: 1,
      rate: 1,
      methods: ["enqueueMany"],
      modes: ["delay-after"],
      delayMs: 3_000,
      maxFaults: 1,
    });
    const parentId = await start("chain-mid", null);
    const parent = await waitFor(() => runStub(parentId).getState(), terminal, 30_000);
    expect(chaosFaults(testEnv).map((f) => `${f.method}:${f.mode}`)).toEqual([
      "enqueueMany:delay-after",
    ]);
    expect(parent.status).toBe("completed");
    expect(superjson.parse(parent.output!)).toBe("mid:leaf");

    // The window really opened: the child had finished before the parent
    // wrote the entry its completion was addressed to.
    const entry = parent.steps.find((s) => s.tokenId?.startsWith("$child:"));
    expect(entry).toBeDefined();
    const childId = entry!.tokenId!.slice("$child:".length) as RunId;
    const child = await runStub(childId).getState();
    expect(child.status).toBe("completed");
    expect(child.finishedAt!).toBeLessThan(entry!.createdAt);

    // Nothing is left kept once the run has settled.
    expect(await keptRows(parentId)).toEqual([]);
  });
});

describe("a batch that settles before its parent registered the wait", () => {
  it("wakes the parent with the batch's totals", { timeout: 60_000 }, async () => {
    setChaosInjector(testEnv, {
      seed: 2,
      rate: 1,
      methods: ["sealBatch"],
      modes: ["delay-after"],
      delayMs: 4_000,
      maxFaults: 1,
    });
    const parentId = await start("batch-echo", { rows: [1, 2] }, env.RUNMILL_BATCH);
    const parent = await waitFor(
      () => runStub(parentId, env.RUNMILL_BATCH).getState(),
      terminal,
      30_000
    );
    expect(chaosFaults(testEnv).map((f) => f.method)).toEqual(["sealBatch"]);
    expect(parent.status).toBe("completed");
    const output = superjson.parse(parent.output!) as {
      total: number;
      succeeded: number;
      outputs: number[];
    };
    expect(output.total).toBe(2);
    expect(output.succeeded).toBe(2);
    expect(output.outputs).toEqual([2, 4]);
    expect(await keptRows(parentId, env.RUNMILL_BATCH)).toEqual([]);
  });
});

describe("kept completions", () => {
  it("are engine-only, first-wins, and cleared when the run settles", { timeout: 30_000 }, async () => {
    const token = `tok-${testEnv}`;
    const runId = await start("gate", { token });
    await waitFor(() => runStub(runId).getState(), (s) => s.status === "waiting");
    const run = () => runStub(runId);
    const result = (v: unknown) => superjson.stringify(v);

    // Only an engine caller asking to keep, and only for an engine token.
    expect(await run().completeWaitpoint("$child:run_missing", result({ ok: true }))).toBe(false);
    expect(
      await run().completeWaitpoint("user-token", result({ ok: true }), { keepIfEarly: true })
    ).toBe(false);
    expect(await keptRows(runId)).toEqual([]);

    // Kept, then a repeat with another value is accepted and changes nothing.
    expect(
      await run().completeWaitpoint("$child:run_missing", result({ ok: true, output: 1 }), {
        keepIfEarly: true,
      })
    ).toBe(true);
    expect(
      await run().completeWaitpoint("$child:run_missing", result({ ok: true, output: 2 }), {
        keepIfEarly: true,
      })
    ).toBe(true);
    expect(await keptRows(runId)).toEqual([
      { tokenId: "$child:run_missing", result: result({ ok: true, output: 1 }) },
    ]);

    // A token the run already holds an entry for is never kept: its own
    // pending entry takes the completion as before.
    expect(
      await stub<TokenStub>(tokenDOName(testEnv, token)).completeTokenById({
        env: testEnv,
        key: token,
        resultJson: result({ go: true }),
      })
    ).toBe(true);
    const done = await waitFor(() => run().getState(), terminal);
    expect(done.status).toBe("completed");

    // The settled run dropped what it kept, and keeps nothing more.
    expect(await keptRows(runId)).toEqual([]);
    expect(
      await run().completeWaitpoint("$child:run_other", result({ ok: true }), { keepIfEarly: true })
    ).toBe(false);
    expect(await keptRows(runId)).toEqual([]);
  });
});
