/**
 * Graceful determinism for batches an older engine already spawned. A run
 * whose `$spawn` step was memoized before storage v15 holds the child run ids
 * rather than a batch id, and its children were enqueued to settle against it
 * one waitpoint each. That run must finish on the path it started on: no batch
 * object exists for it, and creating one would spawn its children a second
 * time.
 *
 * These run the executor directly against a seeded memo, because the shape
 * under test is a memo an engine that no longer exists wrote.
 */
import superjson from "superjson";
import { describe, expect, it } from "vitest";
import {
  completeToken,
  executeReplay,
  hashStepId,
  MemoryMemoStore,
  newBatchId,
  newRunId,
  type BatchMemberOutcome,
  type MemoEntry,
  type ReplayOutcome,
  type RunId,
  type TaskContext,
} from "../src/index";

/** Write the completed `$spawn` entry an older engine would have left. */
function seedSpawn(store: MemoryMemoStore, result: unknown): void {
  const entry: MemoEntry = {
    key: `${hashStepId("$spawn")}#0`,
    id: "$spawn",
    kind: "step",
    seq: 0,
    status: "completed",
    attempts: 1,
    result: superjson.stringify(result),
    createdAt: 1_000_000,
  };
  store.put(entry);
}

interface BatchReport {
  batchId?: string;
  total: number;
  succeeded: number;
  failed: number;
  canceled: number;
  rows: BatchMemberOutcome[];
}

const body = async (_p: null, ctx: TaskContext): Promise<BatchReport> => {
  const result = await ctx.batchTriggerAndWait([
    { taskId: "leaf", payload: { row: 1 } },
    { taskId: "leaf", payload: { row: 2 } },
  ]);
  const page = await result.outcomes({ limit: 10 });
  return {
    batchId: result.batchId,
    total: result.total,
    succeeded: result.succeeded,
    failed: result.failed,
    canceled: result.canceled,
    rows: page.outcomes,
  };
};

/**
 * Replay the body against a seeded store. Neither host hook is supplied: a
 * legacy batch must never reach for the batch object hook, and its children
 * were spawned by the engine that memoized the step.
 */
function pass(store: MemoryMemoStore): Promise<ReplayOutcome> {
  return executeReplay<null, undefined>({
    run: body,
    payload: superjson.stringify(null),
    store,
    now: () => 1_000_000,
  });
}

describe("legacy batch memo", () => {
  it("finishes a `{ batchId, runIds }` batch on the per-child waitpoints", async () => {
    const store = new MemoryMemoStore();
    const batchId = newBatchId();
    const runIds = [newRunId(), newRunId()] as RunId[];
    seedSpawn(store, { batchId, runIds });

    // First pass: the tokens for both children are created and the run parks
    // on the first one, exactly as the engine that spawned them expected.
    const first = await pass(store);
    expect(first.type).toBe("suspended");
    // Both child tokens exist after the first pass, so a later child that
    // settles while the run waits for an earlier one keeps its result. The
    // memo orders by encounter, and only the awaited one has a position yet.
    const tokens = store.all().filter((e) => e.tokenId?.startsWith("$child:") === true);
    expect(tokens.map((e) => e.tokenId).sort()).toEqual(
      runIds.map((id) => `$child:${id}`).sort()
    );
    // Nothing here waits on a batch: no batch object was ever created for it.
    expect(store.all().some((e) => e.tokenId?.startsWith("$batch:") === true)).toBe(false);

    expect(
      completeToken(store, `$child:${runIds[0]}`, superjson.stringify({ ok: true, output: 2 }))
    ).toBe(true);
    expect((await pass(store)).type).toBe("suspended");
    expect(
      completeToken(
        store,
        `$child:${runIds[1]}`,
        superjson.stringify({ ok: false, error: { name: "AbortRunError", message: "bad row" } })
      )
    ).toBe(true);

    const done = await pass(store);
    expect(done.type).toBe("completed");
    const report = superjson.parse((done as { output: string }).output) as BatchReport;
    // The totals a batch reports today, derived from the outcomes this run
    // gathered the old way.
    expect(report.batchId).toBe(batchId);
    expect(report).toMatchObject({ total: 2, succeeded: 1, failed: 1, canceled: 0 });
    expect(report.rows).toEqual([
      { ordinal: 0, taskId: "leaf", runId: runIds[0], ok: true, output: 2 },
      {
        ordinal: 1,
        taskId: "leaf",
        runId: runIds[1],
        ok: false,
        error: { name: "AbortRunError", message: "bad row" },
      },
    ]);
  });

  it("finishes a bare run id array, which is the oldest shape of all", async () => {
    const store = new MemoryMemoStore();
    const runIds = [newRunId(), newRunId()] as RunId[];
    seedSpawn(store, runIds);

    expect((await pass(store)).type).toBe("suspended");
    for (const id of runIds) {
      completeToken(store, `$child:${id}`, superjson.stringify({ ok: true, output: "ok" }));
    }
    const done = await pass(store);
    expect(done.type).toBe("completed");
    const report = superjson.parse((done as { output: string }).output) as BatchReport;
    // A batch that never minted an id reports none, and everything else about
    // the result reads the same as a batch started today.
    expect(report.batchId).toBeUndefined();
    expect(report).toMatchObject({ total: 2, succeeded: 2, failed: 0, canceled: 0 });
  });

  it("counts a canceled member as canceled rather than failed", async () => {
    const store = new MemoryMemoStore();
    const runIds = [newRunId(), newRunId()] as RunId[];
    seedSpawn(store, { batchId: newBatchId(), runIds });
    expect((await pass(store)).type).toBe("suspended");
    completeToken(store, `$child:${runIds[0]}`, superjson.stringify({ ok: true, output: 1 }));
    completeToken(
      store,
      `$child:${runIds[1]}`,
      superjson.stringify({ ok: false, error: { name: "RunCanceled", message: "run canceled" } })
    );
    const done = await pass(store);
    expect(done.type).toBe("completed");
    const report = superjson.parse((done as { output: string }).output) as BatchReport;
    expect(report).toMatchObject({ total: 2, succeeded: 1, failed: 0, canceled: 1 });
  });

  it("pages a legacy batch's outcomes the way a batch object does", async () => {
    const store = new MemoryMemoStore();
    const runIds = [newRunId(), newRunId()] as RunId[];
    seedSpawn(store, { batchId: newBatchId(), runIds });
    const paged = async (_p: null, ctx: TaskContext) => {
      const result = await ctx.batchTriggerAndWait([
        { taskId: "leaf", payload: { row: 1 } },
        { taskId: "leaf", payload: { row: 2 } },
      ]);
      const first = await result.outcomes({ limit: 1 });
      const second = await result.outcomes({ cursor: first.cursor, limit: 1 });
      return { first, second };
    };
    const replay = () =>
      executeReplay<null, undefined>({
        run: paged,
        payload: superjson.stringify(null),
        store,
        now: () => 1_000_000,
      });
    expect((await replay()).type).toBe("suspended");
    for (const id of runIds) {
      completeToken(store, `$child:${id}`, superjson.stringify({ ok: true, output: "ok" }));
    }
    const done = await replay();
    expect(done.type).toBe("completed");
    const output = superjson.parse((done as { output: string }).output) as {
      first: { outcomes: BatchMemberOutcome[]; cursor?: number };
      second: { outcomes: BatchMemberOutcome[]; cursor?: number };
    };
    expect(output.first.outcomes.map((o) => o.ordinal)).toEqual([0]);
    expect(output.first.cursor).toBe(1);
    expect(output.second.outcomes.map((o) => o.ordinal)).toEqual([1]);
    expect(output.second.cursor).toBeUndefined();
  });
});
