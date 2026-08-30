/**
 * These tests run the replay core inside a Durable Object on workerd. They
 * cover SQLite memo storage, alarms, a virtual clock, and waitpoint RPCs.
 */
import {  env, runDurableObjectAlarm } from "cloudflare:test";
import superjson from "superjson";
import { describe, expect, it } from "vitest";
import { parseDuration, type RunId } from "../src/index";
import type { RunSnapshot } from "../src/index";
import { counters } from "./fixtures/worker";

declare module "cloudflare:test" {
  interface ProvidedEnv {
    RUNMILL: DurableObjectNamespace;
  }
}

interface RunStub {
  start(opts: { env: string; runId: RunId; taskId: string; payload: string }): Promise<RunSnapshot>;
  getState(): Promise<RunSnapshot>;
  completeWaitpoint(tokenId: string, resultJson: string): Promise<boolean>;
  advanceClock(ms: number): Promise<void>;
}

let seq = 0;
function freshRun(taskId: string, payload: unknown): { stub: RunStub; start: () => Promise<RunSnapshot> } {
  const runId: RunId = `run_${taskId}-${++seq}`;
  const stub = env.RUNMILL.get(env.RUNMILL.idFromName(`production:run:${runId}`)) as unknown as RunStub;
  return {
    stub,
    start: () => stub.start({ env: "production", runId, taskId, payload: superjson.stringify(payload) }),
  };
}

const output = (s: RunSnapshot) => (s.output !== undefined ? superjson.parse(s.output) : undefined);

describe("run DO", () => {
  it("completes a one-shot task synchronously", async () => {
    const { start } = freshRun("simple", { n: 21 });
    const snap = await start();
    expect(snap.status).toBe("completed");
    expect(output(snap)).toBe(42);
  });

  it("parks on a sleep, then resumes via virtual time with memoized steps", async () => {
    const { stub, start } = freshRun("drip", null);
    const snap = await start();
    expect(snap.status).toBe("waiting");
    expect(counters["drip.a"]).toBe(1);
    expect(counters["drip.b"]).toBeUndefined();

    await stub.advanceClock(parseDuration("2 days") + 1000);
    const done = await stub.getState();
    expect(done.status).toBe("completed");
    expect(output(done)).toBe("AB");
    expect(counters["drip.a"]).toBe(1); // The completed step is read from the memo on replay.
    expect(counters["drip.b"]).toBe(1);
  });

  it("a premature real alarm re-suspends instead of skipping the sleep", async () => {
    const { stub, start } = freshRun("drip", null);
    await start();
    // Fire the pending alarm now, long before the virtual wake time.
    const fired = await runDurableObjectAlarm(
      stub as unknown as DurableObjectStub
    );
    expect(fired).toBe(true);
    const snap = await stub.getState();
    expect(snap.status).toBe("waiting"); // still parked, alarm re-armed
  });

  it("completes a waitpoint over RPC and resumes", async () => {
    const { stub, start } = freshRun("approval", null);
    const snap = await start();
    expect(snap.status).toBe("waiting");

    const ok = await stub.completeWaitpoint("tok-1", superjson.stringify({ ok: true, by: "boss" }));
    expect(ok).toBe(true);
    const done = await stub.getState();
    expect(done.status).toBe("completed");
    expect(output(done)).toBe("approved by boss");

    // A second completion has no pending waitpoint to update.
    expect(await stub.completeWaitpoint("tok-1", superjson.stringify({ ok: false, by: "x" }))).toBe(false);
  });

  it("retries a flaky step across alarm-driven passes", async () => {
    const { stub, start } = freshRun("flaky", null);
    let snap = await start();
    for (let i = 0; i < 10 && snap.status !== "completed"; i++) {
      await stub.advanceClock(parseDuration("1m"));
      snap = await stub.getState();
    }
    expect(snap.status).toBe("completed");
    expect(output(snap)).toBe("recovered");
    expect(counters["flaky.attempts"]).toBe(3);
    const entry = snap.steps.find((s) => s.id === "unreliable");
    expect(entry?.attempts).toBe(3);
    expect(entry?.status).toBe("completed");
  });

  it("suspension survives user try/catch inside the DO too", async () => {
    const { stub, start } = freshRun("catch-sleep", null);
    const snap = await start();
    expect(snap.status).toBe("waiting");
    expect(counters["catch-sleep.caught"]).toBeUndefined();

    await stub.advanceClock(parseDuration("1 day") + 1000);
    const done = await stub.getState();
    expect(done.status).toBe("completed");
    expect(output(done)).toBe("woke");
    expect(counters["catch-sleep.caught"]).toBeUndefined();
  });

  it("keeps a run pending until its missing task returns", async () => {
    const { start } = freshRun("deleted-task", null);
    const snap = await start();
    expect(snap.status).toBe("pending-version");
  });

  it("start is idempotent", async () => {
    const { stub, start } = freshRun("simple", { n: 5 });
    const first = await start();
    const again = await stub.start({
      env: "production",
      runId: first.id,
      taskId: "simple",
      payload: superjson.stringify({ n: 99 }),
    });
    expect(again.id).toBe(first.id);
    expect(output(again)).toBe(10); // original payload, original run
  });
});
