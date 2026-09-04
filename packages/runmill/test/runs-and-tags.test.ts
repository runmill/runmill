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

  it("since takes an absolute datetime as well as a window", async () => {
    const run = await sendReceipt.trigger(
      { orderId: "since-abs-1", to: "a@b.c" },
      { env: testVars() }
    );
    await run.result();

    // A Date and an ISO string both mean "from this instant", so a start an
    // hour ago finds the run and a start in the future does not.
    const hourAgo = new Date(Date.now() - 3_600_000);
    const byDate = await listUntil(
      { task: "send-receipt", since: hourAgo, env: testVars() },
      (r) => r.some((row) => row.runId === run.runId)
    );
    expect(byDate.some((r) => r.runId === run.runId)).toBe(true);

    const byIso = await runs.list({
      task: "send-receipt",
      since: hourAgo.toISOString(),
      env: testVars(),
    });
    expect(byIso.some((r) => r.runId === run.runId)).toBe(true);

    const future = new Date(Date.now() + 30 * 60_000).toISOString();
    const ahead = await runs.list({ task: "send-receipt", since: future, env: testVars() });
    expect(ahead.some((r) => r.runId === run.runId)).toBe(false);

    // Over HTTP the same ISO value filters, and a value that is neither a
    // duration nor a datetime answers 400 rather than 500.
    const auth = { Authorization: "Bearer rm_test_key" };
    const ok = await SELF.fetch(
      `https://app/admin/runmill/api/runs?since=${encodeURIComponent(hourAgo.toISOString())}`,
      { headers: auth }
    );
    expect(ok.status).toBe(200);
    const bad = await SELF.fetch("https://app/admin/runmill/api/runs?since=banana", {
      headers: auth,
    });
    expect(bad.status).toBe(400);
    const body = (await bad.json()) as { error: string };
    expect(body.error).toContain("invalid since");
  });

  it("until closes the window from the other side", async () => {
    const run = await sendReceipt.trigger(
      { orderId: "until-1", to: "a@b.c" },
      { env: testVars() }
    );
    await run.result();

    // A window that ends after the run holds it; one that ends before the run
    // was triggered cannot.
    const hourAgo = new Date(Date.now() - 3_600_000);
    const open = await listUntil(
      {
        task: "send-receipt",
        since: hourAgo,
        until: new Date(Date.now() + 2 * 3_600_000),
        env: testVars(),
      },
      (r) => r.some((row) => row.runId === run.runId)
    );
    expect(open.some((r) => r.runId === run.runId)).toBe(true);

    const closed = await runs.list({
      task: "send-receipt",
      since: hourAgo,
      until: hourAgo.toISOString(),
      env: testVars(),
    });
    expect(closed.some((r) => r.runId === run.runId)).toBe(false);

    // Over HTTP `until` validates like `since`: a typo answers 400.
    const auth = { Authorization: "Bearer rm_test_key" };
    const bad = await SELF.fetch("https://app/admin/runmill/api/runs?until=banana", {
      headers: auth,
    });
    expect(bad.status).toBe(400);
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
