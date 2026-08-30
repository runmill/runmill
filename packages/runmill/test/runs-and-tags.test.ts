/**
 * Run queries by tag and time window, plus full run details through the SDK
 * and HTTP handler.
 */
import { env, SELF } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { runs, type RunsListOptions } from "../src/index";
import { sendReceipt } from "./fixtures/worker";

declare module "cloudflare:test" {
  interface ProvidedEnv {
    RUNMILL: DurableObjectNamespace;
    RUNMILL_ENV: string;
    RUNMILL_API_KEY: string;
  }
}

const envName = `runsapi-${crypto.randomUUID().slice(0, 8)}`;
const testVars = () =>
  ({ ...(env as unknown as Record<string, unknown>), RUNMILL_ENV: envName }) as Record<
    string,
    unknown
  >;

async function listUntil(
  opts: RunsListOptions,
  pred: (rows: Awaited<ReturnType<typeof runs.list>>) => boolean,
  ms = 20_000
) {
  const deadline = Date.now() + ms;
  for (;;) {
    const rows = await runs.list(opts);
    if (pred(rows)) return rows;
    if (Date.now() > deadline) throw new Error(`runs.list timeout; last: ${JSON.stringify(rows)}`);
    await new Promise((r) => setTimeout(r, 25));
  }
}

describe("runs API and tags", () => {
  it("tags flow from trigger to tag lists and the run snapshot", async () => {
    const run = await sendReceipt.trigger(
      { orderId: "tagged-1", to: "a@b.c" },
      { env: testVars(), tags: ["org:acme", "kind:receipt"] }
    );
    await run.result();

    const byTag = await listUntil(
      { tag: "org:acme", env: testVars() },
      (rows) => rows.some((r) => r.runId === run.runId && r.status === "completed")
    );
    expect(byTag[0]!.taskId).toBe("send-receipt");

    const snap = await runs.get(run.runId, { env: testVars() });
    expect(snap?.tags).toEqual(["org:acme", "kind:receipt"]);
    expect(snap?.status).toBe("completed");
  });

  it("index rows carry the run's tags and attempt count", async () => {
    const tag = `org:row-${crypto.randomUUID().slice(0, 8)}`;
    const run = await sendReceipt.trigger(
      { orderId: "row-1", to: "a@b.c" },
      { env: testVars(), tags: [tag] }
    );
    await run.result();

    const rows = await listUntil(
      { tag, env: testVars() },
      (r) => r.some((row) => row.runId === run.runId && row.status === "completed")
    );
    const row = rows.find((r) => r.runId === run.runId)!;
    expect(row.tags).toEqual([tag]);
    // One attempt record, because the task body settled on its first pass.
    expect(row.attempts).toBe(1);
  });

  it("windowed index lists and misses behave", async () => {
    const run = await sendReceipt.trigger(
      { orderId: "windowed-1", to: "a@b.c" },
      { env: testVars() }
    );
    await run.result();

    const rows = await listUntil(
      { task: "send-receipt", since: "1h", env: testVars() },
      (r) => r.some((row) => row.runId === run.runId)
    );
    expect(rows.every((r) => r.taskId === "send-receipt")).toBe(true);

    expect(await runs.list({ tag: "never-used-tag", env: testVars() })).toEqual([]);
    expect(await runs.get("run_no-such", { env: testVars() })).toBeUndefined();
  });

  it("works over HTTP: trigger with tags, list by tag", async () => {
    const tag = `org:http-${crypto.randomUUID().slice(0, 8)}`;
    const auth = { Authorization: "Bearer rm_test_key" };
    const trigger = await SELF.fetch("https://app/admin/runmill/api/tasks/send-receipt/trigger", {
      method: "POST",
      headers: { ...auth, "Content-Type": "application/json" },
      body: JSON.stringify({ payload: { orderId: "http-1", to: "h@b.c" }, tags: [tag] }),
    });
    expect(trigger.status).toBe(200);
    const { runId } = (await trigger.json()) as { runId: string };

    const deadline = Date.now() + 20_000;
    for (;;) {
      const res = await SELF.fetch(
        `https://app/admin/runmill/api/runs?tag=${encodeURIComponent(tag)}`,
        { headers: auth }
      );
      expect(res.status).toBe(200);
      const body = (await res.json()) as {
        runs: Array<{ runId: string; status: string; tags?: string[]; attempts?: number }>;
      };
      const row = body.runs.find((r) => r.runId === runId && r.status === "completed");
      if (row !== undefined) {
        // The v12 index columns travel over the route untouched.
        expect(row.tags).toEqual([tag]);
        expect(row.attempts).toBe(1);
        break;
      }
      if (Date.now() > deadline) throw new Error(`HTTP tag list timeout: ${JSON.stringify(body)}`);
      await new Promise((r) => setTimeout(r, 25));
    }
  });
});
