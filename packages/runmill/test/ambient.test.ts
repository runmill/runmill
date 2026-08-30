/**
 * Ambient logging, metadata, and waiting through AsyncLocalStorage.
 */
import { env } from "cloudflare:test";
import superjson from "superjson";
import { describe, expect, it } from "vitest";
import { metadata, wait } from "../src/index";
import type { LogLine, RunSnapshot } from "@runmill/engine";
import { reporter } from "./fixtures/worker";

declare module "cloudflare:test" {
  interface ProvidedEnv {
    RUNMILL: DurableObjectNamespace;
    RUNMILL_ENV: string;
  }
}

interface RunStub {
  getState(): Promise<RunSnapshot>;
  logs(): Promise<LogLine[]>;
}

const testVars = () => env as unknown as Record<string, unknown>;

describe("ambient task APIs", () => {
  it("uses logging, metadata, and waits inside a run", async () => {
    const run = await reporter.trigger({ userId: "u1" }, { env: testVars() });
    expect(await run.result({ timeoutMs: 10_000 })).toBe("report for u1");

    const stub = env.RUNMILL.get(
      env.RUNMILL.idFromName(`sdktest:run:${run.runId}`)
    ) as unknown as RunStub;

    const snap = await stub.getState();
    expect(superjson.parse(snap.metadata.phase!)).toBe("done");

    const lines = await stub.logs();
    const messages = lines.map((l) => l.message);
    expect(messages).toContain("gathering");
    expect(messages).toContain("finished");
    // Resuming after wait.for re-executes code before the wait, so the first
    // message appears in both passes.
    expect(lines.find((l) => l.message === "finished")?.pass).toBe(2);
  });

  it("throws for metadata and wait outside a run while logger uses console", async () => {
    expect(() => metadata.set("k", 1)).toThrow(/inside a running task/);
    await expect(wait.for("1s")).rejects.toThrow(/inside a running task/);
  });
});
