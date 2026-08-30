import { describe, expect, it } from "vitest";
import { AbortRunError, StepError } from "../src/index";
import { createHarness } from "./harness";

describe("memoized replay", () => {
  it("executes each step exactly once across suspensions", async () => {
    const calls = { a: 0, b: 0, between: 0 };
    const h = createHarness(
      async (_p: { x: number }, { step, wait }) => {
        const a = await step.do("a", () => {
          calls.a++;
          return 41;
        });
        calls.between++; // code between steps re-executes every pass
        await wait.for("1 day");
        const b = await step.do("b", () => {
          calls.b++;
          return a + 1;
        });
        return { b };
      },
      { payload: { x: 1 } }
    );

    const outcome = await h.settle();
    expect(outcome.type).toBe("completed");
    expect(h.output(outcome)).toEqual({ b: 42 });
    expect(calls.a).toBe(1);
    expect(calls.b).toBe(1);
    expect(calls.between).toBe(2); // Code between steps runs once per replay pass.
  });

  it("round-trips rich types through the memo with SuperJSON", async () => {
    const when = new Date("2026-08-26T12:00:00Z");
    const h = createHarness(
      async (_p: null, { step, wait }) => {
        const rich = await step.do("rich", () => ({
          when,
          m: new Map([["k", 1]]),
          s: new Set(["a"]),
          big: 123n,
          u: undefined as string | undefined,
          re: /abc/gi,
        }));
        await wait.for("1h"); // force a replay so "rich" comes from the memo
        return rich;
      },
      { payload: null }
    );

    const outcome = await h.settle();
    expect(outcome.type).toBe("completed");
    const out = h.output(outcome) as {
      when: Date;
      m: Map<string, number>;
      s: Set<string>;
      big: bigint;
      u: string | undefined;
      re: RegExp;
    };
    expect(out.when).toBeInstanceOf(Date);
    expect(out.when.getTime()).toBe(when.getTime());
    expect(out.m).toBeInstanceOf(Map);
    expect(out.m.get("k")).toBe(1);
    expect(out.s.has("a")).toBe(true);
    expect(out.big).toBe(123n);
    expect(out.u).toBeUndefined();
    expect(out.re.source).toBe("abc");
  });

  it("retries a failing step within its own budget", async () => {
    let attempts = 0;
    const h = createHarness(
      async (_p: null, { step }) =>
        step.do("flaky", { retry: { maxAttempts: 5, minDelay: "1s" } }, () => {
          attempts++;
          if (attempts < 3) throw new Error("smtp down");
          return "sent";
        }),
      { payload: null }
    );

    const outcome = await h.settle();
    expect(outcome.type).toBe("completed");
    expect(h.output(outcome)).toBe("sent");
    expect(attempts).toBe(3);
  });

  it("throws a catchable StepError after the budget is exhausted", async () => {
    let caught: unknown;
    const h = createHarness(
      async (_p: null, { step }) => {
        try {
          await step.do("doomed", { retry: { maxAttempts: 2, minDelay: "1s" } }, () => {
            throw new Error("always broken");
          });
        } catch (err) {
          caught = err; // The task catches StepError before compensating.
          return "fallback";
        }
        return "unreachable";
      },
      { payload: null }
    );

    const outcome = await h.settle();
    expect(outcome.type).toBe("completed");
    expect(h.output(outcome)).toBe("fallback");
    expect(caught).toBeInstanceOf(StepError);
    expect((caught as StepError).stepId).toBe("doomed");
    expect((caught as StepError).attempts).toBe(2);
  });

  it("fails the run without retrying the body when StepError is uncaught", async () => {
    const h = createHarness(
      async (_p: null, { step }) =>
        step.do("doomed", { retry: { maxAttempts: 2, minDelay: "1s" } }, () => {
          throw new Error("always broken");
        }),
      { payload: null, retry: { maxAttempts: 5, minDelay: "1s" } }
    );

    const outcome = await h.settle();
    expect(outcome.type).toBe("failed");
    if (outcome.type === "failed") {
      expect(outcome.error.name).toBe("StepError");
      expect(outcome.aborted).toBe(false);
      expect(outcome.runAttempts).toBe(0); // body budget untouched
    }
  });

  it("AbortRunError inside a step fails immediately without retries", async () => {
    let attempts = 0;
    const h = createHarness(
      async (_p: null, { step }) =>
        step.do("check", { retry: { maxAttempts: 5, minDelay: "1s" } }, () => {
          attempts++;
          throw new AbortRunError("user deleted");
        }),
      { payload: null }
    );

    const outcome = await h.settle();
    expect(outcome.type).toBe("failed");
    if (outcome.type === "failed") {
      expect(outcome.aborted).toBe(true);
      expect(outcome.error.name).toBe("AbortRunError");
    }
    expect(attempts).toBe(1);
  });

  it("a one-shot body gets the task retry budget", async () => {
    let attempts = 0;
    const h = createHarness(
      async () => {
        attempts++;
        if (attempts < 2) throw new Error("transient");
        return "ok";
      },
      { payload: null, retry: { maxAttempts: 3, minDelay: "5s" } }
    );

    const outcome = await h.settle();
    expect(outcome.type).toBe("completed");
    expect(h.output(outcome)).toBe("ok");
    expect(attempts).toBe(2);
    expect(h.getRunAttempts()).toBe(1);
  });

  it("ends a one-shot body in failure after maxAttempts", async () => {
    let attempts = 0;
    const h = createHarness(
      async () => {
        attempts++;
        throw new Error("permanently broken");
      },
      { payload: null, retry: { maxAttempts: 3, minDelay: "5s" } }
    );

    const outcome = await h.settle();
    expect(outcome.type).toBe("failed");
    expect(attempts).toBe(3);
    if (outcome.type === "failed") expect(outcome.runAttempts).toBe(3);
  });

  it("completed steps keep cached results when the body retries", async () => {
    const calls = { expensive: 0 };
    let bodyAttempts = 0;
    const h = createHarness(
      async (_p: null, { step }) => {
        const v = await step.do("expensive", () => {
          calls.expensive++;
          return 7;
        });
        bodyAttempts++;
        if (bodyAttempts < 2) throw new Error("hiccup after the step");
        return v * 2;
      },
      { payload: null, retry: { maxAttempts: 3, minDelay: "1s" } }
    );

    const outcome = await h.settle();
    expect(outcome.type).toBe("completed");
    expect(h.output(outcome)).toBe(14);
    expect(calls.expensive).toBe(1); // memoized across the body retry
  });
});
