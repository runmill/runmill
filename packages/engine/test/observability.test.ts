/**
 * Each run stores a capped log tagged by replay pass. Metadata supports
 * SuperJSON values with set and append operations. Snapshots return both.
 */
import {  env } from "cloudflare:test";
import superjson from "superjson";
import { describe, expect, it } from "vitest";
import { runDOName, type LogLine, type RunSnapshot, type RunId } from "../src/index";

declare module "cloudflare:test" {
  interface ProvidedEnv {
    RUNMILL: DurableObjectNamespace;
  }
}

interface RunStub {
  start(opts: { env: string; runId: RunId; taskId: string; payload: string }): Promise<RunSnapshot>;
  getState(): Promise<RunSnapshot>;
  logs(opts?: { limit?: number }): Promise<LogLine[]>;
}

describe("run observability", () => {
  it("captures logs and metadata through a run", async () => {
    const runId = "run_obs-1";
    const stub = env.RUNMILL.get(
      env.RUNMILL.idFromName(runDOName("production", runId))
    ) as unknown as RunStub;

    const snap = await stub.start({
      env: "production",
      runId,
      taskId: "observant",
      payload: superjson.stringify(null),
    });
    expect(snap.status).toBe("completed");

    const lines = await stub.logs();
    expect(lines.map((l) => [l.level, l.message])).toEqual([
      ["info", "starting"],
      ["warn", "done"],
    ]);
    expect(superjson.parse(lines[0]!.data!)).toEqual({ n: 1 });
    expect(lines.every((l) => l.pass === 1)).toBe(true);

    expect(superjson.parse(snap.metadata.progress!)).toBe(0.5);
    expect(superjson.parse(snap.metadata.events!)).toEqual(["worked", "again"]);
  });
});
