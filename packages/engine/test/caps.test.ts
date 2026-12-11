/**
 * Log, stream, and span caps are configurable per deployment. Logs and spans
 * keep the newest rows, streams keep the first chunks, and an invalid cap
 * rejects the config.
 */
import { defineRunmill } from "../src/do/index";
import { indexTargets, validateIndexConfig } from "../src/index";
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

describe("index layout", () => {
  it("rejects at startup a layout the default run listing cannot read", () => {
    // The default listing reads 25 hours, which touches up to 26 one-hour
    // buckets, so 30 shards fit under the 800 index objects a query may read
    // and 31 do not.
    expect(() => defineRunmill({}, { index: { shards: 30 } })).not.toThrow();
    expect(() => defineRunmill({}, { index: { shards: 31 } })).toThrowError(
      /index layout of 31 shards and buckets of 1 hour cannot serve the default run listing: its 25 hour window can touch 806 index objects, and one query reads at most 800, which leaves room under the 1,000 Durable Object calls every Workers plan allows a request\. index\.shards × \(25 hours ÷ index\.bucketMs \+ 1\) must be at most 800: lower index\.shards \(at most 30 with buckets of 1 hour\), raise index\.bucketMs, or on the Workers Paid plan raise index\.maxQueryTargets \(up to 5000\)/
    );
    // Five-minute buckets on the default four shards: 301 buckets, 1,204 objects.
    expect(() => defineRunmill({}, { index: { bucketMs: 300_000 } })).toThrowError(
      /can touch 1204 index objects.*at most 2 with buckets of 5 minutes/
    );
    expect(() => defineRunmill({}, { index: { shards: 0 } })).toThrowError(/index\.shards must be a whole number/);
    expect(() => defineRunmill({}, { index: { bucketMs: 1.5 } })).toThrowError(/index\.bucketMs must be a whole number/);
  });

  it("accepts a larger layout when the ceiling is raised, and reads by the raised ceiling", () => {
    expect(() => defineRunmill({}, { index: { shards: 64, maxQueryTargets: 2_000 } })).not.toThrow();
    expect(() => defineRunmill({}, { index: { shards: 80, maxQueryTargets: 2_000 } })).toThrowError(
      /one query reads at most 2000 \(index\.maxQueryTargets\)\. .*at most 76 with buckets of 1 hour/
    );
    expect(() => defineRunmill({}, { index: { maxQueryTargets: 5_001 } })).toThrowError(
      /index\.maxQueryTargets must be a whole number from 1 to 5000/
    );
    expect(() => defineRunmill({}, { index: { maxQueryTargets: 0 } })).toThrowError(
      /index\.maxQueryTargets must be a whole number from 1 to 5000/
    );
    // Twelve days on four shards is 1,156 objects: over the default, under 2,000.
    expect(() => indexTargets(0, 12 * 86_400_000, 4, 3_600_000)).toThrow();
    expect(indexTargets(0, 12 * 86_400_000, 4, 3_600_000, 2_000)).toHaveLength(1_156);
  });

  it("serves the default listing at the widest accepted layout wherever the window falls", () => {
    for (const [shards, bucketMs] of [[30, 3_600_000], [2, 300_000], [4, 3_600_000], [1, 112_641]] as const) {
      validateIndexConfig({ shards, bucketMs });
      for (let i = 0; i < 200; i++) {
        const now = 1_700_000_000_000 + Math.floor(Math.random() * 30 * 86_400_000);
        expect(() => indexTargets(now - 24 * 3_600_000, now + 3_600_000, shards, bucketMs)).not.toThrow();
      }
    }
  });

  it("tells a caller with a window too wide how far to narrow it", () => {
    expect(() => indexTargets(0, 12 * 86_400_000, 4, 3_600_000)).toThrowError(
      "runs query spans 1156 index objects (289 buckets of 1 hour on 4 shards), above the maximum of 800. Narrow the time window (since and until) to at most 199 hours."
    );
    // The window it names fits.
    expect(() => indexTargets(1_800_000, 1_800_000 + 199 * 3_600_000, 4, 3_600_000)).not.toThrow();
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
