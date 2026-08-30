/**
 * Persisted stream chunks in run snapshots and WebSocket subscriptions.
 */
import { env, SELF } from "cloudflare:test";
import superjson from "superjson";
import { describe, expect, it } from "vitest";
import { runs, stream } from "../src/index";
import { generateReport } from "./fixtures/worker";

declare module "cloudflare:test" {
  interface ProvidedEnv {
    RUNMILL: DurableObjectNamespace;
    RUNMILL_ENV: string;
    RUNMILL_API_KEY: string;
  }
}

const envName = `streams-${crypto.randomUUID().slice(0, 8)}`;
const testVars = () =>
  ({ ...(env as unknown as Record<string, unknown>), RUNMILL_ENV: envName }) as Record<
    string,
    unknown
  >;

describe("ambient stream()", () => {
  it("persists chunks onto the run snapshot, replay-safe for late joiners", async () => {
    const run = await generateReport.trigger(
      { prompt: "the mill turns" },
      { env: testVars() }
    );
    const output = await run.result();
    expect(output).toEqual({ reportId: "report-3" });

    const snap = await runs.get(run.runId, { env: testVars() });
    expect(snap?.streams.report?.join("")).toBe("the mill turns ");
    expect(superjson.parse(snap!.metadata.phase!)).toBe("generating");
  });

  it("exposes streams over the HTTP live-tail snapshot", async () => {
    // Trigger over HTTP so both sides resolve the worker's own env.
    const auth = { Authorization: "Bearer rm_test_key" };
    const trigger = await SELF.fetch("https://app/admin/runmill/api/tasks/generate-report/trigger", {
      method: "POST",
      headers: { ...auth, "Content-Type": "application/json" },
      body: JSON.stringify({ payload: { prompt: "over http" } }),
    });
    expect(trigger.status).toBe(200);
    const { runId } = (await trigger.json()) as { runId: string };

    const deadline = Date.now() + 20_000;
    for (;;) {
      const res = await SELF.fetch(`https://app/admin/runmill/api/runs/${runId}`, { headers: auth });
      if (res.status === 200) {
        const body = (await res.json()) as { run: { status: string } };
        if (body.run.status === "completed") break;
      }
      if (Date.now() > deadline) throw new Error("run did not complete over HTTP");
      await new Promise((r) => setTimeout(r, 25));
    }

    // A subscriber that connects after completion receives stored chunks in
    // the initial snapshot.
    const res = await SELF.fetch(
      `https://app/admin/runmill/api/runs/${runId}/stream`,
      { headers: { ...auth, Upgrade: "websocket" } }
    );
    expect(res.status).toBe(101);
    const ws = res.webSocket!;
    ws.accept();
    const first = await new Promise<{ type: string; run?: { streams: Record<string, string[]> } }>(
      (resolve) =>
        ws.addEventListener("message", (evt) =>
          resolve(JSON.parse(String((evt as MessageEvent).data)))
        )
    );
    expect(first.type).toBe("snapshot");
    expect(first.run?.streams.report?.join("")).toBe("over http ");
    ws.close();
  });

  it("rejects outside a running task", async () => {
    await expect(stream("nope", ["x"])).rejects.toThrow(/inside a running task/);
  });
});
