import type { RunId } from "@runmill/engine";
/**
 * Realtime run and tag subscriptions over the handler's WebSocket routes.
 * Tests cover scoped JWTs, SuperJSON decoding, stored stream chunks, and
 * status updates against the Durable Object engine.
 */
import { env, SELF } from "cloudflare:test";
import superjson from "superjson";
import { describe, expect, it } from "vitest";
import {
  RunSubscription,
  TagSubscription,
  type ConnectFn,
} from "../src/client/subscriptions";
import { publicToken } from "../src/index";

declare module "cloudflare:test" {
  interface ProvidedEnv {
    RUNMILL: DurableObjectNamespace;
    RUNMILL_ENV: string;
    RUNMILL_API_KEY: string;
  }
}

const workerVars = () => env as unknown as Record<string, unknown>;
const admin = { Authorization: "Bearer rm_test_key" };

// Workerd opens test WebSockets through SELF's fetch upgrade.
const connect: ConnectFn = async (url) => {
  const res = await SELF.fetch(`https://app${url}`, { headers: { Upgrade: "websocket" } });
  if (res.status !== 101) throw new Error(`upgrade failed: ${res.status}`);
  const ws = res.webSocket!;
  ws.accept();
  return ws;
};

async function adminTrigger(taskId: string, payload: unknown, tags?: string[]): Promise<RunId> {
  const res = await SELF.fetch(`https://app/admin/runmill/api/tasks/${taskId}/trigger`, {
    method: "POST",
    headers: { ...admin, "Content-Type": "application/json" },
    body: JSON.stringify({ payload, tags }),
  });
  expect(res.status).toBe(200);
  return ((await res.json()) as { runId: RunId }).runId;
}

async function until<T>(get: () => T, pred: (v: T) => boolean, ms = 20_000): Promise<T> {
  const deadline = Date.now() + ms;
  for (;;) {
    const v = get();
    if (pred(v)) return v;
    if (Date.now() > deadline) throw new Error(`timeout; last: ${JSON.stringify(v)}`);
    await new Promise((r) => setTimeout(r, 25));
  }
}

describe("run subscription", () => {
  it("applies the initial snapshot and later status updates", async () => {
    const key = `sub-${crypto.randomUUID().slice(0, 8)}`;
    const runId = await adminTrigger("expense", { key, amount: 42 });
    const token = await publicToken({ run: runId }, { env: workerVars(), expiresIn: "5m" });

    const sub = new RunSubscription<string>(runId, {
      baseUrl: "/admin/runmill",
      accessToken: token,
      connect,
    });
    // The initial snapshot may arrive before the run enters its waiting state.
    const waiting = await until(sub.getSnapshot, (s) => s.run?.status === "waiting");
    expect(waiting.error).toBeUndefined();

    const complete = await SELF.fetch(
      `https://app/admin/runmill/api/waitpoints/${key}/complete`,
      {
        method: "POST",
        headers: { ...admin, "Content-Type": "application/json" },
        body: JSON.stringify({ approved: true, by: "sub-test" }),
      }
    );
    expect(complete.status).toBe(200);

    const done = await until(sub.getSnapshot, (s) => s.run?.status === "completed");
    expect(done.run!.output).toBe("approved by sub-test");
    sub.close();
  });

  it("replays persisted streams and decodes metadata for a late joiner", async () => {
    const runId = await adminTrigger("generate-report", { prompt: "late joiner test" });
    // Subscribe after completion to test restoration from stored state.
    const deadline = Date.now() + 20_000;
    for (;;) {
      const res = await SELF.fetch(`https://app/admin/runmill/api/runs/${runId}`, { headers: admin });
      if (res.status === 200) {
        const { run } = (await res.json()) as { run: { status: string } };
        if (run.status === "completed") break;
      }
      if (Date.now() > deadline) throw new Error("generate-report did not finish");
      await new Promise((r) => setTimeout(r, 25));
    }

    const token = await publicToken({ run: runId }, { env: workerVars(), expiresIn: "5m" });
    const sub = new RunSubscription<{ reportId: string }>(runId, {
      baseUrl: "/admin/runmill",
      accessToken: token,
      connect,
    });
    const state = await until(sub.getSnapshot, (s) => s.run !== undefined);
    expect(state.streams.report?.join("")).toBe("late joiner test ");
    expect(state.run!.metadata.phase).toBe("generating");
    expect(state.run!.output).toEqual({ reportId: "report-3" });
    sub.close();
  });

  it("applies metadata append deltas to the local view", async () => {
    const key = `append-${crypto.randomUUID().slice(0, 8)}`;
    const runId = await adminTrigger("audit-trail", { key });
    const token = await publicToken({ run: runId }, { env: workerVars(), expiresIn: "5m" });

    const sub = new RunSubscription(runId, {
      baseUrl: "/admin/runmill",
      accessToken: token,
      connect,
    });
    await until(sub.getSnapshot, (s) => s.run?.status === "waiting");

    const complete = await SELF.fetch(`https://app/admin/runmill/api/waitpoints/${key}/complete`, {
      method: "POST",
      headers: { ...admin, "Content-Type": "application/json" },
      body: JSON.stringify({ ok: true }),
    });
    expect(complete.status).toBe(200);

    // Each frame carries one element; the client rebuilds the list.
    const done = await until(sub.getSnapshot, (s) => s.run?.status === "completed");
    expect(done.run!.metadata.events).toEqual(["resumed", "approved"]);

    // The client view matches the list the run DO persisted.
    const res = await SELF.fetch(`https://app/admin/runmill/api/runs/${runId}`, { headers: admin });
    const { run } = (await res.json()) as { run: { metadata: Record<string, string> } };
    expect(superjson.parse(run.metadata.events!)).toEqual(done.run!.metadata.events);
    sub.close();
  });

  it("surfaces auth failures as state.error, not an exception", async () => {
    const runId = await adminTrigger("send-receipt", { orderId: "sub-noauth", to: "a@b.c" });
    const sub = new RunSubscription(runId, { baseUrl: "/admin/runmill", connect });
    const state = await until(sub.getSnapshot, (s) => s.error !== undefined);
    expect(state.error!.message).toMatch(/401/);
    sub.close();
  });
});

describe("tag subscription", () => {
  it("adds completed runs after an empty snapshot", async () => {
    const tag = `org:sub-${crypto.randomUUID().slice(0, 8)}`;
    const token = await publicToken({ tag }, { env: workerVars(), expiresIn: "5m" });
    const sub = new TagSubscription(tag, {
      baseUrl: "/admin/runmill",
      accessToken: token,
      connect,
    });
    // Subscribe before any run carries the tag.
    await until(sub.getSnapshot, (s) => s.runs.length === 0 && s.error === undefined);

    const runId = await adminTrigger("send-receipt", { orderId: "sub-tag", to: "a@b.c" }, [tag]);
    const state = await until(sub.getSnapshot, (s) =>
      s.runs.some((r) => r.runId === runId && r.status === "completed")
    );
    expect(state.runs[0]!.taskId).toBe("send-receipt");
    sub.close();
  });
});
