/**
 * A `trigger` inside a task body is recorded, so replay returns the same run.
 *
 * The SDK's `task.trigger` hands the executor a `start` callback through
 * `ctx.recordTrigger`. These tests drive the executor directly with a `start`
 * that stands in for the queue: it remembers every key it was asked for and
 * answers with the run id the key derives to, which is what the SDK enqueues.
 * The Worker and app paths end to end are in `packages/runmill/test`.
 */
import superjson from "superjson";
import { describe, expect, it } from "vitest";
import {
  deriveTriggeredRunId,
  executeReplay,
  hashStepId,
  MemoryMemoStore,
  type MemoEntry,
  type MemoStore,
  type ReplayOutcome,
  type TaskContext,
  type TriggeredChild,
  UNORDERED_SEQ,
} from "../src/index";

type Body = (payload: null, ctx: TaskContext) => unknown;

const PARENT = "run_parent";
const triggerKey = (taskId: string, n = 0) => `${hashStepId(`$trigger:${taskId}`)}#${n}`;

/** An upsert that never rewrites `seq`, as SQLite storage behaves. */
class StickySeqStore implements MemoStore {
  #rows = new Map<string, MemoEntry>();
  all(): MemoEntry[] {
    return [...this.#rows.values()].sort((a, b) => a.seq - b.seq).map((e) => ({ ...e }));
  }
  put(entry: MemoEntry): void {
    const prior = this.#rows.get(entry.key);
    this.#rows.set(entry.key, { ...entry, seq: prior?.seq ?? entry.seq });
  }
}

/**
 * Drive a body pass by pass. `start` records the key and answers with the
 * derived id; `fail` makes the next start land and then throw, the shape of a
 * reply lost after the enqueue landed.
 */
function driver(store: MemoStore, body: Body) {
  let clock = 1_000_000;
  let runAttempts = 0;
  const keys: string[] = [];
  const created = new Set<string>();
  const outcomes: ReplayOutcome[] = [];
  const warnings: string[] = [];
  let failNext = 0;
  let holdNext: Promise<void> | undefined;
  const start = async (childKey: string): Promise<TriggeredChild> => {
    keys.push(childKey);
    const runId = await deriveTriggeredRunId(PARENT, childKey);
    created.add(runId);
    if (holdNext) {
      const hold = holdNext;
      holdNext = undefined;
      await hold;
    }
    if (failNext > 0) {
      failNext -= 1;
      throw new Error("reply lost");
    }
    return { runId, deduplicated: false };
  };
  let run = body;
  async function pass(): Promise<ReplayOutcome> {
    const outcome = await executeReplay<null, undefined>({
      run: (p, ctx) =>
        run(p, {
          ...ctx,
          // What the SDK's `trigger` does with the context: hand over a start.
          trigger: (taskId: string) => ctx.recordTrigger!(taskId, start),
        } as TaskContext & { trigger: (taskId: string) => Promise<TriggeredChild> }),
      payload: superjson.stringify(null),
      store,
      now: () => clock,
      runAttempts,
      retry: { maxAttempts: 3, minDelay: 10 },
      warn: (m) => warnings.push(m),
      runInfo: { id: PARENT, taskId: "parent", queue: "parent", createdAt: 0, tags: [], env: "test" },
    });
    runAttempts = outcome.runAttempts;
    outcomes.push(outcome);
    return outcome;
  }
  return {
    pass,
    keys,
    created,
    warnings,
    advance: (ms: number) => (clock += ms),
    setRun: (next: Body) => (run = next),
    failNext: (n = 1) => (failNext = n),
    holdNext: (p: Promise<void>) => (holdNext = p),
    drift: () => outcomes.flatMap((o) => o.drift ?? []),
  };
}

type WithTrigger = TaskContext & { trigger: (taskId: string) => Promise<TriggeredChild> };
const t = (ctx: TaskContext) => (ctx as WithTrigger).trigger;

describe("a trigger in the body", () => {
  it("starts its child on the first pass and returns that run on every pass after", async () => {
    const seen: string[] = [];
    const store = new MemoryMemoStore();
    const d = driver(store, async (_p, ctx) => {
      const child = await t(ctx)("leaf");
      seen.push(child.runId);
      await ctx.wait.for(100);
      await ctx.wait.for(100);
      return child.runId;
    });
    expect((await d.pass()).type).toBe("suspended");
    d.advance(200);
    expect((await d.pass()).type).toBe("suspended");
    d.advance(200);
    const done = await d.pass();
    expect(done.type).toBe("completed");

    const expected = await deriveTriggeredRunId(PARENT, triggerKey("leaf"));
    expect(d.keys).toEqual([triggerKey("leaf")]);
    expect(seen).toEqual([expected, expected, expected]);
    const entry = store.all().find((e) => e.id === "$trigger:leaf")!;
    expect(entry.status).toBe("completed");
    expect(superjson.parse(entry.result!)).toEqual({ runId: expected, deduplicated: false });
    expect(d.drift()).toEqual([]);
  });

  it("gives each call its own key, counted per task", async () => {
    const d = driver(new MemoryMemoStore(), async (_p, ctx) => {
      await t(ctx)("leaf");
      await t(ctx)("other");
      await t(ctx)("leaf");
      return "done";
    });
    expect((await d.pass()).type).toBe("completed");
    expect(d.keys).toEqual([triggerKey("leaf", 0), triggerKey("other", 0), triggerKey("leaf", 1)]);
  });

  it("records nothing when start throws, and the caller sees the error as it was", async () => {
    // A lost reply: the child landed, the call threw. The body does not catch
    // it, so the attempt fails and the retry reaches the same call with the
    // same key, which is what lets the queue answer with the run that exists.
    const errors: unknown[] = [];
    const store = new MemoryMemoStore();
    const d = driver(store, async (_p, ctx) => {
      try {
        return (await t(ctx)("leaf")).runId;
      } catch (err) {
        errors.push(err);
        throw err;
      }
    });
    d.failNext();
    const first = await d.pass();
    expect(first).toMatchObject({ type: "suspended", reason: "run-retry" });
    expect((errors[0] as Error).message).toBe("reply lost");
    expect(store.all().some((e) => e.id === "$trigger:leaf")).toBe(false);
    d.advance(1_000);
    const done = await d.pass();
    expect(done.type).toBe("completed");
    expect(d.keys).toEqual([triggerKey("leaf"), triggerKey("leaf")]);
    expect(d.created.size).toBe(1);
  });

  it("asks for the same child when the pass ended before the reply came back", async () => {
    // An unawaited trigger, then a wait: the pass parks before the start
    // answers, so nothing is recorded. The next pass derives the same key.
    let release!: () => void;
    const store = new MemoryMemoStore();
    const d = driver(store, async (_p, ctx) => {
      void t(ctx)("leaf");
      await ctx.wait.for(100);
      return "done";
    });
    d.holdNext(new Promise<void>((r) => (release = r)));
    expect((await d.pass()).type).toBe("suspended");
    release();
    await new Promise((r) => setTimeout(r, 0));
    expect(store.all().some((e) => e.id === "$trigger:leaf")).toBe(false);
    d.advance(200);
    expect((await d.pass()).type).toBe("completed");
    expect(d.keys).toEqual([triggerKey("leaf"), triggerKey("leaf")]);
    expect(d.created.size).toBe(1);
  });

  it("records an unawaited trigger whose reply arrives while the pass runs", async () => {
    const store = new MemoryMemoStore();
    const d = driver(store, async (_p, ctx) => {
      void t(ctx)("leaf");
      await ctx.step.do("later", async () => {
        await new Promise((r) => setTimeout(r, 5));
        return 1;
      });
      await ctx.wait.for(100);
      return "done";
    });
    expect((await d.pass()).type).toBe("suspended");
    d.advance(200);
    expect((await d.pass()).type).toBe("completed");
    expect(d.keys).toEqual([triggerKey("leaf")]);
    expect(d.drift()).toEqual([]);
  });

  it("stores its entry unordered, at no position of its own", async () => {
    const store = new StickySeqStore();
    const d = driver(store, async (_p, ctx) => {
      await ctx.step.do("a", () => 1);
      await t(ctx)("leaf");
      await ctx.step.do("b", () => 2);
      return "done";
    });
    expect((await d.pass()).type).toBe("completed");
    const bySeq = Object.fromEntries(store.all().map((e) => [e.id, e.seq]));
    expect(bySeq.a).toBe(0);
    expect(bySeq.b).toBe(1);
    expect(bySeq["$trigger:leaf"]).toBeGreaterThanOrEqual(UNORDERED_SEQ);
  });
});

describe("a trigger inside a step", () => {
  it("asks for the same child on every attempt of the step and records no entry of its own", async () => {
    const store = new MemoryMemoStore();
    const d = driver(store, async (_p, ctx) => {
      return ctx.step.do("send", async ({ attempt }) => {
        const first = await t(ctx)("leaf");
        await t(ctx)("leaf");
        await t(ctx)("other");
        if (attempt === 1) throw new Error("flaky");
        return first.runId;
      });
    });
    expect((await d.pass())).toMatchObject({ type: "suspended", reason: "retry" });
    d.advance(1_000);
    const done = await d.pass();
    expect(done.type).toBe("completed");

    const stepKey = `${hashStepId("send")}#0`;
    const inStep = [
      `${stepKey}/${triggerKey("leaf", 0)}`,
      `${stepKey}/${triggerKey("leaf", 1)}`,
      `${stepKey}/${triggerKey("other", 0)}`,
    ];
    expect(d.keys).toEqual([...inStep, ...inStep]);
    expect(d.created.size).toBe(3);
    expect(store.all().map((e) => e.id)).toEqual(["send"]);
    expect(superjson.parse(store.all()[0]!.result!)).toBe(
      await deriveTriggeredRunId(PARENT, inStep[0]!)
    );
  });
});

describe("a run an engine that did not record triggers started", () => {
  // The old code triggered between "a" and the sleep and recorded nothing for
  // it. After the upgrade the replay reaches the trigger with no entry, so it
  // starts the child once more (the run it started before has a minted id
  // nothing can recover) and records it. That entry must not read as drift.
  const seed = (store: MemoStore) => {
    store.put({
      key: `${hashStepId("a")}#0`,
      id: "a",
      kind: "step",
      seq: 0,
      status: "completed",
      attempts: 1,
      result: superjson.stringify(1),
      createdAt: 1,
      bodyAttempt: 0,
    });
    store.put({
      key: `${hashStepId("$sleep")}#0`,
      id: "$sleep",
      kind: "sleep",
      seq: 1,
      status: "pending",
      attempts: 0,
      resumeAt: 1_000_050,
      createdAt: 1,
      bodyAttempt: 0,
    });
  };
  const body: Body = async (_p, ctx) => {
    await ctx.step.do("a", () => 1);
    await t(ctx)("leaf");
    await ctx.wait.for(100);
    await ctx.step.do("b", () => 2);
    return "done";
  };

  it("replays past the new entry without reporting drift", async () => {
    for (const store of [new MemoryMemoStore(), new StickySeqStore()]) {
      seed(store);
      const d = driver(store, body);
      // The sleep is not due yet: the pass records the trigger and parks.
      const parked = await d.pass();
      expect(parked).toMatchObject({ type: "suspended", reason: "sleep" });
      d.advance(100);
      const done = await d.pass();
      expect(done.type).toBe("completed");
      expect(d.keys).toEqual([triggerKey("leaf")]);
      expect(d.drift()).toEqual([]);
      expect(d.warnings.filter((w) => w.includes("drift"))).toEqual([]);
    }
  });

  it("replays without drift when the trigger was the last thing before the park", async () => {
    // The pass that parked on the sleep under the old code is replayed by
    // the new code, which now creates an entry ahead of the recorded wait.
    for (const store of [new MemoryMemoStore(), new StickySeqStore()]) {
      seed(store);
      const d = driver(store, async (_p, ctx) => {
        await ctx.step.do("a", () => 1);
        await t(ctx)("leaf");
        await ctx.wait.for(100);
        return "done";
      });
      d.advance(100);
      expect((await d.pass()).type).toBe("completed");
      expect(d.drift()).toEqual([]);
    }
  });
});
