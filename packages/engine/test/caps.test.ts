/**
 * Log, stream, and span caps are configurable per deployment. Logs and spans
 * keep the newest rows, streams keep the first chunks, and an invalid cap
 * rejects the config.
 */
import { defineRunmill } from "../src/do/index";
import {  env } from "cloudflare:test";
import superjson from "superjson";
import { describe, expect, it } from "vitest";
import {
  runDOName,
  type LogLine,
  type RunSnapshot,
  type RunId,
  type RunTrace,
} from "../src/index";

declare module "cloudflare:test" {
  interface ProvidedEnv {
    RUNMILL: DurableObjectNamespace;
    RUNMILL_CAPS: DurableObjectNamespace;
  }
}

interface RunStub {
  start(opts: { env: string; runId: RunId; taskId: string; payload: string }): Promise<RunSnapshot>;
  logs(opts?: { limit?: number }): Promise<LogLine[]>;
  getTrace(opts?: { logs?: number }): Promise<RunTrace>;
}

const stubIn = (ns: DurableObjectNamespace, runId: RunId) =>
  ns.get(ns.idFromName(runDOName("production", runId))) as unknown as RunStub;

describe("configurable log and stream caps", () => {
  it("keeps the newest logs.keep lines and the first streams.keep chunks", async () => {
    const stub = stubIn(env.RUNMILL_CAPS, "run_caps-small");
    const snap = await stub.start({
      env: "production",
      runId: "run_caps-small",
      taskId: "chatty",
      payload: superjson.stringify({ lines: 8, chunks: 5 }),
    });
    expect(snap.status).toBe("completed");

    // The capped class keeps the 3 newest lines of the 8 written.
    const lines = await stub.logs();
    expect(lines.map((l) => l.message)).toEqual(["line 5", "line 6", "line 7"]);

    // The capped class persists the first 2 chunks of the 5 streamed.
    expect(snap.streams.out).toEqual(["c0", "c1"]);
  });

  it("keeps everything under the default caps", async () => {
    const stub = stubIn(env.RUNMILL, "run_caps-default");
    const snap = await stub.start({
      env: "production",
      runId: "run_caps-default",
      taskId: "chatty",
      payload: superjson.stringify({ lines: 8, chunks: 5 }),
    });
    expect(snap.status).toBe("completed");
    expect((await stub.logs()).map((l) => l.message)).toEqual(
      Array.from({ length: 8 }, (_, i) => `line ${i}`)
    );
    expect(snap.streams.out).toEqual(["c0", "c1", "c2", "c3", "c4"]);
  });

  it("rejects a cap below 1", () => {
    expect(() => defineRunmill({}, { logs: { keep: 0 } })).toThrowError(
      /logs\.keep must be a whole number of at least 1/
    );
    expect(() => defineRunmill({}, { streams: { keep: 2.5 } })).toThrowError(
      /streams\.keep must be a whole number of at least 1/
    );
    expect(() => defineRunmill({}, { trace: { keep: 0 } })).toThrowError(
      /trace\.keep must be a whole number of at least 1/
    );
    expect(() => defineRunmill({}, { trace: { keep: 1.5 } })).toThrowError(
      /trace\.keep must be a whole number of at least 1/
    );
  });
});

describe("configurable span cap", () => {
  it("keeps the newest trace.keep span rows and marks the trace truncated", async () => {
    const stub = stubIn(env.RUNMILL_CAPS, "run_caps-spans");
    const snap = await stub.start({
      env: "production",
      runId: "run_caps-spans",
      taskId: "many-steps",
      payload: superjson.stringify({ steps: 6 }),
    });
    expect(snap.status).toBe("completed");

    // Six steps opened six rows; the capped class keeps the newest 3, which
    // are the last three steps the body ran.
    const trace = await stub.getTrace();
    const steps = trace.spans.filter((s) => s.kind === "step");
    expect(steps).toHaveLength(3);
    expect(steps.map((s) => s.name)).toEqual(["s3", "s4", "s5"]);
    expect(trace.truncated).toBe(true);
    // The attempt framing is assembled from attempt records, so it survives.
    expect(trace.spans.some((s) => s.kind === "attempt")).toBe(true);
  });

  it("keeps every span under the default cap", async () => {
    const stub = stubIn(env.RUNMILL, "run_caps-spans-default");
    const snap = await stub.start({
      env: "production",
      runId: "run_caps-spans-default",
      taskId: "many-steps",
      payload: superjson.stringify({ steps: 6 }),
    });
    expect(snap.status).toBe("completed");

    const trace = await stub.getTrace();
    expect(trace.spans.filter((s) => s.kind === "step").map((s) => s.name)).toEqual([
      "s0",
      "s1",
      "s2",
      "s3",
      "s4",
      "s5",
    ]);
    expect(trace.truncated).toBe(false);
  });
});
