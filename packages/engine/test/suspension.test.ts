/**
 * Parking leaves the awaited promise unsettled, so user error handling cannot
 * catch suspension. If another promise wins a race against the parked wait,
 * later engine calls are skipped and reported through a warning.
 */
import { describe, expect, it } from "vitest";
import { WaitpointTimeoutError } from "../src/index";
import { createHarness } from "./harness";

describe("suspension control flow", () => {
  it("user try/catch around a wait cannot swallow the suspension", async () => {
    let caught = false;
    let afterWait = 0;
    const h = createHarness(
      async (_p: null, { wait }) => {
        try {
          await wait.for("1 day");
        } catch {
          caught = true; // must never happen
        }
        afterWait++;
        return "done";
      },
      { payload: null }
    );

    const first = await h.pass();
    expect(first.type).toBe("suspended");
    if (first.type === "suspended") expect(first.reason).toBe("sleep");
    expect(caught).toBe(false);
    expect(afterWait).toBe(0); // body is parked, not proceeding

    const outcome = await h.settle();
    expect(outcome.type).toBe("completed");
    expect(caught).toBe(false);
    expect(afterWait).toBe(1);
  });

  it("retry backoff suspension also survives try/catch around the awaited step", async () => {
    let attempts = 0;
    let caughtAtSuspension = false;
    const h = createHarness(
      async (_p: null, { step }) => {
        try {
          return await step.do("flaky", { retry: { maxAttempts: 3, minDelay: "10s" } }, () => {
            attempts++;
            if (attempts < 2) throw new Error("transient");
            return "ok";
          });
        } catch {
          caughtAtSuspension = true; // Only a final StepError can reach this branch.
          return "swallowed";
        }
      },
      { payload: null }
    );

    const first = await h.pass();
    expect(first.type).toBe("suspended");
    if (first.type === "suspended") expect(first.reason).toBe("retry");
    expect(caughtAtSuspension).toBe(false); // backoff did not throw into user code

    const outcome = await h.settle();
    expect(outcome.type).toBe("completed");
    expect(h.output(outcome)).toBe("ok");
    expect(caughtAtSuspension).toBe(false);
  });

  it("runs a finally block on the resumed pass but not the suspending pass", async () => {
    let finallyRan = 0;
    const h = createHarness(
      async (_p: null, { wait }) => {
        try {
          await wait.for("1h");
        } finally {
          finallyRan++;
        }
        return "done";
      },
      { payload: null }
    );

    await h.pass();
    expect(finallyRan).toBe(0); // The replay pass ends at suspension.

    const outcome = await h.settle();
    expect(outcome.type).toBe("completed");
    expect(finallyRan).toBe(1);
  });

  it("warns about code that races past a wait and skips later steps", async () => {
    let lateStepRan = 0;
    const h = createHarness(
      async (_p: null, { step, wait }) => {
        // A user "timeout" pattern that would corrupt a sentinel-based engine:
        await Promise.race([wait.for("1 day"), Promise.resolve("escaped")]);
        await step.do("after", () => {
          lateStepRan++;
          return "ran";
        });
        return "done";
      },
      { payload: null }
    );

    const first = await h.pass();
    expect(first.type).toBe("suspended"); // the wait still wins the pass
    expect(lateStepRan).toBe(0); // The engine skips the escaped step.
    expect(h.warnings.some((w) => w.includes("after the run suspended"))).toBe(true);

    // On resume the wait resolves instantly, the race passes through, and the
    // step runs normally.
    const outcome = await h.settle();
    expect(outcome.type).toBe("completed");
    expect(lateStepRan).toBe(1);
  });

  it("a token waitpoint parks with no resumeAt and resumes on completion", async () => {
    const h = createHarness(
      async (_p: null, { wait }) => {
        const decision = await wait.forToken<{ approved: boolean; by: string }>({
          id: "expense-42",
        });
        return decision.approved ? `approved by ${decision.by}` : "rejected";
      },
      { payload: null }
    );

    const first = await h.settle();
    expect(first.type).toBe("suspended");
    if (first.type === "suspended") {
      expect(first.reason).toBe("token");
      expect(first.resumeAt).toBeUndefined();
    }

    expect(h.completeToken("expense-42", { approved: true, by: "boss" })).toBe(true);
    const outcome = await h.settle();
    expect(outcome.type).toBe("completed");
    expect(h.output(outcome)).toBe("approved by boss");
  });

  it("token timeout throws a catchable WaitpointTimeoutError", async () => {
    let caught: unknown;
    const h = createHarness(
      async (_p: null, { wait }) => {
        try {
          await wait.forToken({ id: "never-completed", timeout: "7 days" });
          return "completed";
        } catch (err) {
          caught = err;
          return "timed-out-fallback";
        }
      },
      { payload: null }
    );

    const outcome = await h.settle(); // auto-advances to the timeout
    expect(outcome.type).toBe("completed");
    expect(h.output(outcome)).toBe("timed-out-fallback");
    expect(caught).toBeInstanceOf(WaitpointTimeoutError);
    expect((caught as WaitpointTimeoutError).tokenId).toBe("never-completed");
  });

  it("fails the run without retrying the task after an uncaught token timeout", async () => {
    const h = createHarness(
      async (_p: null, { wait }) => wait.forToken({ id: "t", timeout: "1h" }),
      { payload: null, retry: { maxAttempts: 5, minDelay: "1s" } }
    );

    const outcome = await h.settle();
    expect(outcome.type).toBe("failed");
    if (outcome.type === "failed") {
      expect(outcome.error.name).toBe("WaitpointTimeoutError");
      expect(outcome.runAttempts).toBe(0);
    }
  });

  it("rejects concurrent steps before either result is persisted", async () => {
    const h = createHarness(
      async (_p: null, { step }) => {
        await Promise.all([
          step.do("a", async () => {
            await null;
            return 1;
          }),
          step.do("b", async () => 2),
        ]);
        return "done";
      },
      { payload: null, retry: { maxAttempts: 5, minDelay: "1s" } }
    );

    const outcome = await h.settle();
    expect(outcome.type).toBe("failed");
    if (outcome.type === "failed") {
      expect(outcome.error.name).toBe("EngineError");
      expect(outcome.error.message).toContain("parallel steps");
      expect(outcome.runAttempts).toBe(0); // The engine does not retry a timeout failure.
    }
  });
});
