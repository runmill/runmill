/**
 * Typed child runs sharing a queue with a concurrency limit of one.
 */
import { env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { importContacts, upsertRow } from "./fixtures/worker";

declare module "cloudflare:test" {
  interface ProvidedEnv {
    RUNMILL: DurableObjectNamespace;
    RUNMILL_ENV: string;
  }
}

const testVars = () => env as unknown as Record<string, unknown>;

describe("typed triggerAndWait", () => {
  it("fan-out completes with typed child outputs on a shared constrained queue", async () => {
    const run = await importContacts.trigger(
      { orgId: "acme", values: [1, 2, 3] },
      { env: testVars() }
    );
    const output = await run.result({ timeoutMs: 10_000 });
    expect(output).toEqual({ ids: ["acme-1", "acme-2", "acme-3"], failed: 0 });
  });

  it("rejects triggerAndWait outside a task run", async () => {
    await expect(upsertRow.triggerAndWait({ orgId: "x", value: 1 })).rejects.toThrow(
      /inside a running task/
    );
  });
});
