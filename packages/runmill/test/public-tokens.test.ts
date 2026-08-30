/**
 * Public-token signatures, expiry, environment binding, and resource scopes.
 * The API key remains the administrator credential.
 */
import { env, SELF } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { publicToken, verifyPublicToken } from "../src/index";
import { sendReceipt } from "./fixtures/worker";

declare module "cloudflare:test" {
  interface ProvidedEnv {
    RUNMILL: DurableObjectNamespace;
    RUNMILL_ENV: string;
    RUNMILL_API_KEY: string;
  }
}

// Mint tokens for the same environment that SELF passes to the handler.
const workerVars = () => env as unknown as Record<string, unknown>;
const admin = { Authorization: "Bearer rm_test_key" };

async function adminTrigger(taskId: string, payload: unknown, tags?: string[]): Promise<string> {
  const res = await SELF.fetch(`https://app/admin/runmill/api/tasks/${taskId}/trigger`, {
    method: "POST",
    headers: { ...admin, "Content-Type": "application/json" },
    body: JSON.stringify({ payload, tags }),
  });
  expect(res.status).toBe(200);
  return ((await res.json()) as { runId: string }).runId;
}

/** Retry while a queued run has no Durable Object state. */
async function getUntil200(url: string, headers: Record<string, string>): Promise<Response> {
  const deadline = Date.now() + 20_000;
  for (;;) {
    const res = await SELF.fetch(url, { headers });
    if (res.status === 200 || Date.now() > deadline) return res;
    if (res.status !== 404) return res; // Authentication failures are final.
    await new Promise((r) => setTimeout(r, 25));
  }
}

describe("public tokens", () => {
  it("limits REST and WebSocket access to one run", async () => {
    const runId = await adminTrigger("send-receipt", { orderId: "jwt-1", to: "a@b.c" });
    const otherId = await adminTrigger("send-receipt", { orderId: "jwt-2", to: "a@b.c" });
    const token = await publicToken({ run: runId }, { env: workerVars(), expiresIn: "5m" });

    const ok = await getUntil200(`https://app/admin/runmill/api/runs/${runId}`, {
      Authorization: `Bearer ${token}`,
    });
    expect(ok.status).toBe(200);

    // A valid token for another run still returns 401.
    const other = await SELF.fetch(`https://app/admin/runmill/api/runs/${otherId}`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    expect(other.status).toBe(401);

    // Browser WebSocket clients pass the token in the query string.
    const ws = await SELF.fetch(
      `https://app/admin/runmill/api/runs/${runId}/stream?token=${encodeURIComponent(token)}`,
      { headers: { Upgrade: "websocket" } }
    );
    expect(ws.status).toBe(101);
    ws.webSocket!.accept();
    ws.webSocket!.close();

    const bare = await SELF.fetch(`https://app/admin/runmill/api/runs/${runId}`);
    expect(bare.status).toBe(401);
  });

  it("rejects tampered and expired tokens", async () => {
    const runId = await adminTrigger("send-receipt", { orderId: "jwt-3", to: "a@b.c" });
    const token = await publicToken({ run: runId }, { env: workerVars(), expiresIn: "5m" });

    const [h, b] = token.split(".");
    const forged = `${h}.${b}.AAAA`;
    expect(await verifyPublicToken(forged, "rm_test_key")).toBeUndefined();
    const res = await SELF.fetch(`https://app/admin/runmill/api/runs/${runId}`, {
      headers: { Authorization: `Bearer ${forged}` },
    });
    expect(res.status).toBe(401);

    const expired = await publicToken({ run: runId }, { env: workerVars(), expiresIn: "0s" });
    expect(await verifyPublicToken(expired, "rm_test_key")).toBeUndefined();

    // A token signed with another secret does not verify.
    expect(await verifyPublicToken(token, "some-other-secret")).toBeUndefined();
  });

  it("limits triggering to one task and returns a run token", async () => {
    const triggerToken = await publicToken(
      { trigger: "send-receipt" },
      { env: workerVars(), expiresIn: "5m" }
    );

    const res = await SELF.fetch("https://app/admin/runmill/api/tasks/send-receipt/trigger", {
      method: "POST",
      headers: { Authorization: `Bearer ${triggerToken}`, "Content-Type": "application/json" },
      body: JSON.stringify({ payload: { orderId: "jwt-trig", to: "t@b.c" } }),
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { runId: string; token?: string };
    expect(body.token).toBeDefined();

    // The response token grants access to the new run.
    const follow = await getUntil200(`https://app/admin/runmill/api/runs/${body.runId}`, {
      Authorization: `Bearer ${body.token}`,
    });
    expect(follow.status).toBe(200);

    // The original token cannot trigger another task.
    const wrongTask = await SELF.fetch("https://app/admin/runmill/api/tasks/doomed/trigger", {
      method: "POST",
      headers: { Authorization: `Bearer ${triggerToken}`, "Content-Type": "application/json" },
      body: JSON.stringify({ payload: { key: "x" } }),
    });
    expect(wrongTask.status).toBe(401);
  });

  it("limits list and stream access to one tag", async () => {
    const tag = `org:jwt-${crypto.randomUUID().slice(0, 8)}`;
    const tagToken = await publicToken({ tag }, { env: workerVars(), expiresIn: "5m" });
    await adminTrigger("send-receipt", { orderId: "jwt-tag", to: "a@b.c" }, [tag]);

    const list = await SELF.fetch(
      `https://app/admin/runmill/api/runs?tag=${encodeURIComponent(tag)}`,
      { headers: { Authorization: `Bearer ${tagToken}` } }
    );
    expect(list.status).toBe(200);

    // The token cannot read an unfiltered list or another tag.
    expect(
      (await SELF.fetch("https://app/admin/runmill/api/runs", {
        headers: { Authorization: `Bearer ${tagToken}` },
      })).status
    ).toBe(401);
    expect(
      (await SELF.fetch("https://app/admin/runmill/api/runs?tag=org:other", {
        headers: { Authorization: `Bearer ${tagToken}` },
      })).status
    ).toBe(401);

    const ws = await SELF.fetch(
      `https://app/admin/runmill/api/tags/${encodeURIComponent(tag)}/stream?token=${encodeURIComponent(tagToken)}`,
      { headers: { Upgrade: "websocket" } }
    );
    expect(ws.status).toBe(101);
    ws.webSocket!.accept();
    ws.webSocket!.close();
  });

  it("never accepts the admin key in the query string", async () => {
    const runId = await adminTrigger("send-receipt", { orderId: "qs-key", to: "a@b.c" });

    // An admin route ignores the query credential.
    const list = await SELF.fetch("https://app/admin/runmill/api/tasks?token=rm_test_key");
    expect(list.status).toBe(401);

    // So does a WebSocket upgrade route, where only scoped tokens belong.
    const ws = await SELF.fetch(
      `https://app/admin/runmill/api/runs/${runId}/stream?token=rm_test_key`,
      { headers: { Upgrade: "websocket" } }
    );
    expect(ws.status).toBe(401);
  });

  it("mints a scoped token for admins and refuses everyone else", async () => {
    const runId = await adminTrigger("send-receipt", { orderId: "mint-1", to: "a@b.c" });

    const res = await SELF.fetch("https://app/admin/runmill/api/tokens", {
      method: "POST",
      headers: { ...admin, "Content-Type": "application/json" },
      body: JSON.stringify({ scope: `run:${runId}`, expiresIn: "5m" }),
    });
    expect(res.status).toBe(200);
    const { token } = (await res.json()) as { token: string };
    expect((await verifyPublicToken(token, "rm_test_key"))?.scope).toBe(`run:${runId}`);

    // The minted token reads its run, in the header and in the query string.
    const read = await getUntil200(`https://app/admin/runmill/api/runs/${runId}`, {
      Authorization: `Bearer ${token}`,
    });
    expect(read.status).toBe(200);
    const ws = await SELF.fetch(
      `https://app/admin/runmill/api/runs/${runId}/stream?token=${encodeURIComponent(token)}`,
      { headers: { Upgrade: "websocket" } }
    );
    expect(ws.status).toBe(101);
    ws.webSocket!.accept();
    ws.webSocket!.close();

    // A scoped token cannot mint another token, and neither can an anonymous caller.
    const escalate = await SELF.fetch("https://app/admin/runmill/api/tokens", {
      method: "POST",
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      body: JSON.stringify({ scope: `run:${runId}` }),
    });
    expect(escalate.status).toBe(401);
    const anonymous = await SELF.fetch("https://app/admin/runmill/api/tokens", {
      method: "POST",
      body: JSON.stringify({ scope: `run:${runId}` }),
    });
    expect(anonymous.status).toBe(401);
  });

  it("rejects a malformed mint request with 400", async () => {
    const unknownScope = await SELF.fetch("https://app/admin/runmill/api/tokens", {
      method: "POST",
      headers: { ...admin, "Content-Type": "application/json" },
      body: JSON.stringify({ scope: "database:everything" }),
    });
    expect(unknownScope.status).toBe(400);

    const noScope = await SELF.fetch("https://app/admin/runmill/api/tokens", {
      method: "POST",
      headers: { ...admin, "Content-Type": "application/json" },
      body: JSON.stringify({ expiresIn: "5m" }),
    });
    expect(noScope.status).toBe(400);

    const badJson = await SELF.fetch("https://app/admin/runmill/api/tokens", {
      method: "POST",
      headers: { ...admin, "Content-Type": "application/json" },
      body: "{not json",
    });
    expect(badJson.status).toBe(400);

    const badDuration = await SELF.fetch("https://app/admin/runmill/api/tokens", {
      method: "POST",
      headers: { ...admin, "Content-Type": "application/json" },
      body: JSON.stringify({ scope: "tag:org:1", expiresIn: "soon" }),
    });
    expect(badDuration.status).toBe(400);
  });

  it("mints a run token from RunHandle.publicToken()", async () => {
    const run = await sendReceipt.trigger(
      { orderId: "handle-token", to: "h@b.c" },
      { env: workerVars() }
    );
    const token = await run.publicToken({ expiresIn: "1h" });
    const claims = await verifyPublicToken(token, "rm_test_key");
    expect(claims?.scope).toBe(`run:${run.runId}`);
    expect(claims?.env).toBe("sdktest");

    const res = await getUntil200(`https://app/admin/runmill/api/runs/${run.runId}`, {
      Authorization: `Bearer ${token}`,
    });
    expect(res.status).toBe(200);
  });
});
