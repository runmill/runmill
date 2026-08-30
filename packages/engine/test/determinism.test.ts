/**
 * Memo entries use a hashed step id and occurrence count instead of their
 * position. After task code changes, renamed steps run again, added steps run
 * when reached, and removed pending steps are ignored with a warning.
 */
import { describe, expect, it } from "vitest";
import type { TaskContext } from "../src/index";
import { createHarness } from "./harness";

describe("replay after task changes", () => {
  it("repeated step ids in a loop get occurrence counters, each memoized once", async () => {
    let executions = 0;
    const h = createHarness(
      async (_p: null, { step, wait }) => {
        const results: number[] = [];
        for (let i = 0; i < 3; i++) {
          results.push(
            await step.do("poll", () => {
              executions++;
              return i * 10;
            })
          );
          await wait.for("1m");
        }
        return results;
      },
      { payload: null }
    );

    const outcome = await h.settle();
    expect(outcome.type).toBe("completed");
    expect(h.output(outcome)).toEqual([0, 10, 20]);
    expect(executions).toBe(3); // one real execution per occurrence, ever

    const pollEntries = h.store.all().filter((e) => e.id === "poll");
    expect(pollEntries).toHaveLength(3);
    expect(new Set(pollEntries.map((e) => e.key)).size).toBe(3);
  });

  it("renaming a step id forces re-execution after a deploy", async () => {
    const calls = { charge: 0, chargeV2: 0, final: 0 };
    const h = createHarness(
      async (_p: null, { step, wait }: TaskContext) => {
        await step.do("charge", () => {
          calls.charge++;
          return "charged-v1";
        });
        await wait.for("1 day");
        await step.do("final", () => calls.final++);
        return "v1";
      },
      { payload: null }
    );

    const first = await h.pass();
    expect(first.type).toBe("suspended");
    expect(calls.charge).toBe(1);

    // Renaming the step after changing its charge logic forces a new result.
    h.setRun(async (_p: null, { step, wait }: TaskContext) => {
      await step.do("charge-v2", () => {
        calls.chargeV2++;
        return "charged-v2";
      });
      await wait.for("1 day");
      await step.do("final", () => calls.final++);
      return "v2";
    });

    const outcome = await h.settle();
    expect(outcome.type).toBe("completed");
    expect(h.output(outcome)).toBe("v2");
    expect(calls.chargeV2).toBe(1); // The renamed step executes with a new memo key.
    expect(calls.charge).toBe(1); // The engine leaves the old memo entry unused.
    expect(calls.final).toBe(1);
  });

  it("executes a step added mid-run and warns about the order change", async () => {
    const calls = { a: 0, b: 0 };
    const h = createHarness(
      async (_p: null, { step, wait }: TaskContext) => {
        await step.do("a", () => calls.a++);
        await wait.for("2 days");
        return "v1";
      },
      { payload: null }
    );

    const first = await h.pass();
    expect(first.type).toBe("suspended");

    // The updated task inserts step "b" before the sleep.
    h.setRun(async (_p: null, { step, wait }: TaskContext) => {
      await step.do("a", () => calls.a++);
      await step.do("b", () => calls.b++);
      await wait.for("2 days");
      return "v2";
    });

    const outcome = await h.settle();
    expect(outcome.type).toBe("completed");
    expect(calls.a).toBe(1); // The unchanged id returns its cached result.
    expect(calls.b).toBe(1); // The added step executes when first encountered.
    expect(h.warnings.some((w) => w.includes("step order drift"))).toBe(true);
  });

  it("ignores a removed pending step and emits a warning", async () => {
    const h = createHarness(
      async (_p: null, { step, wait }: TaskContext) => {
        await step.do("prepare", () => "ready");
        await wait.forToken({ id: "approval" });
        return "v1";
      },
      { payload: null }
    );

    const first = await h.settle();
    expect(first.type).toBe("suspended"); // The first pass waits on the token.

    // The updated task removes the waitpoint.
    h.setRun(async (_p: null, { step }: TaskContext) => {
      await step.do("prepare", () => "ready");
      return "v2-no-approval";
    });

    const outcome = await h.settle();
    expect(outcome.type).toBe("completed");
    expect(h.output(outcome)).toBe("v2-no-approval");
    expect(h.warnings.some((w) => w.includes("unconsumed pending step"))).toBe(true);
  });

  it("uses id hashes and occurrence counters instead of step positions", async () => {
    const h = createHarness(
      async (_p: null, { step, wait }: TaskContext) => {
        await step.do("only", () => 1);
        await wait.for("1h");
        return "done";
      },
      { payload: null }
    );

    await h.pass();
    const keysBefore = h.store.all().map((e) => e.key).sort();
    await h.settle();
    const keysAfter = h.store
      .all()
      .map((e) => e.key)
      .sort();
    expect(keysAfter).toEqual(keysBefore); // The same operations keep the same memo keys.
    for (const key of keysAfter) expect(key).toMatch(/^[0-9a-f]{8}#\d+$/);
  });
});
