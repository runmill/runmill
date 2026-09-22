/**
 * Connected runners: a process that dials the engine, registers as an
 * instance of an app, and takes passes over sockets. The runner here is the
 * real `connect()` with a socket factory that goes through the test worker,
 * so the pool, the executor socket on the run object, placement by
 * capacity, and loss all run end to end in one isolate.
 */
import { env, SELF } from "cloudflare:test";
import superjson from "superjson";
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import type { RunSnapshot, RunTrace, RunnerInstance } from "@runmill/engine";
import { connect, type Runner, type RunnerSocket } from "../src/runner";
import { appControl, gpuTask } from "./fixtures/worker";

declare module "cloudflare:test" {
  interface ProvidedEnv {
    RUNMILL: DurableObjectNamespace;
    RUNMILL_ENV: string;
    RUNMILL_API_KEY: string;
  }
}

const BASE = "https://app/admin/runmill";
const AUTH = { Authorization: "Bearer rm_test_key" };
const api = (path: string, init: RequestInit = {}) =>
  SELF.fetch(`${BASE}${path}`, { ...init, headers: { ...AUTH, ...(init.headers ?? {}) } });

/** A WebSocket opened through the test worker, as a runner would open one. */
async function selfSocket(url: string): Promise<RunnerSocket> {
  const res = await SELF.fetch(url, { headers: { Upgrade: "websocket" } });
  if (res.status !== 101 || !res.webSocket) {
    throw new Error(`upgrade to ${url} answered ${res.status}: ${await res.text()}`);
  }
  const ws = res.webSocket;
  ws.accept();
  return {
    send: (data) => ws.send(data),
    close: (code, reason) => ws.close(code, reason),
    onMessage: (handler) => ws.addEventListener("message", (event) => handler(String(event.data))),
    onClose: (handler) => ws.addEventListener("close", () => handler()),
  };
}

const runners: Runner[] = [];
function startRunner(over: { instance?: string; capacity?: number } = {}): Runner {
  const runner = connect({
    tasks: { gpuTask },
    app: "gpu",
    url: BASE,
    apiKey: "rm_test_key",
    fetch: (url: string, init?: RequestInit) => SELF.fetch(url, init),
    socket: selfSocket,
    region: "lab",
    ...over,
  });
  runners.push(runner);
  return runner;
}

async function waitRun(runId: string, ok: (r: RunSnapshot) => boolean, what: string, ms = 25_000) {
  const deadline = Date.now() + ms;
  let last: RunSnapshot | undefined;
  for (;;) {
    const res = await api(`/api/runs/${runId}`);
    if (res.ok) {
      last = ((await res.json()) as { run: RunSnapshot }).run;
      if (ok(last)) return last;
    }
    if (Date.now() > deadline) {
      throw new Error(`${runId} never reached ${what}; last ${last?.status}/${last?.session?.state}`);
    }
    await new Promise((r) => setTimeout(r, 25));
  }
}

async function waitRunners(ok: (list: RunnerInstance[]) => boolean, what: string) {
  const deadline = Date.now() + 10_000;
  for (;;) {
    const list = ((await (await api("/api/runners")).json()) as { runners: RunnerInstance[] }).runners;
    if (ok(list)) return list;
    if (Date.now() > deadline) throw new Error(`runners never ${what}: ${JSON.stringify(list)}`);
    await new Promise((r) => setTimeout(r, 25));
  }
}

const trigger = async (payload: unknown) => {
  const res = await api("/api/tasks/gpu-task/trigger", { method: "POST", body: JSON.stringify({ payload }) });
  expect(res.status).toBe(200);
  return ((await res.json()) as { runId: string }).runId;
};

beforeAll(() => {
  appControl.env = env;
});
afterEach(async () => {
  for (const runner of runners.splice(0)) await runner.close();
  await waitRunners((list) => list.length === 0, "drained");
});

describe("a connected runner", () => {
  it("registers, takes a pass over a socket, and the run shows where it ran", async () => {
    const runner = startRunner({ instance: "gpu-1" });
    await runner.ready();
    const listed = await waitRunners((list) => list.some((r) => r.instance === "gpu-1"), "listed gpu-1");
    expect(listed.find((r) => r.instance === "gpu-1")).toMatchObject({ app: "gpu", capacity: 1, inFlight: 0, tasks: ["gpu-task"] });
    const apps = ((await (await api("/api/apps")).json()) as { apps: Array<{ app: string; url: string }> }).apps;
    expect(apps.find((a) => a.app === "gpu")?.url).toBe("connect:gpu");

    const runId = await trigger({ n: 7 });
    const done = await waitRun(runId, (r) => r.status === "completed", "completed");
    expect(superjson.parse(done.output!)).toEqual({ squared: 49 });
    expect(done.session).toMatchObject({ app: "gpu", instance: "gpu-1", region: "lab", state: "ended", pass: 1 });
    const { trace } = (await (await api(`/api/runs/${runId}/trace`)).json()) as { trace: RunTrace };
    expect(trace.spans.filter((s) => s.kind === "dispatch")).toHaveLength(1);
    expect(trace.spans.some((s) => s.kind === "step" && s.name === "square")).toBe(true);
    expect(trace.logs.map((l) => l.message)).toContain("gpu task");
    expect(runner.inFlight).toBe(0);
  });

  it("queues a pass past capacity and places it when a slot frees", async () => {
    const runner = startRunner({ instance: "gpu-solo", capacity: 1 });
    await runner.ready();
    const first = await trigger({ n: 2, holdMs: 800 });
    await waitRun(first, (r) => r.session?.state === "attached", "first attached");
    const second = await trigger({ n: 3 });
    const queued = await waitRun(second, (r) => r.session?.state === "queued", "second queued");
    expect(queued.session?.error).toMatch(/at capacity/);
    const runnersNow = await waitRunners((list) => list.some((r) => r.instance === "gpu-solo"), "listed");
    expect(runnersNow.find((r) => r.instance === "gpu-solo")?.inFlight).toBe(1);
    const firstDone = await waitRun(first, (r) => r.status === "completed", "first completed");
    expect(superjson.parse(firstDone.output!)).toEqual({ squared: 4 });
    const secondDone = await waitRun(second, (r) => r.status === "completed", "second completed");
    expect(superjson.parse(secondDone.output!)).toEqual({ squared: 9 });
    expect(secondDone.session).toMatchObject({ instance: "gpu-solo", state: "ended", pass: 1 });
  });

  it("spreads passes across instances by load", async () => {
    const a = startRunner({ instance: "gpu-a", capacity: 1 });
    const b = startRunner({ instance: "gpu-b", capacity: 1 });
    await Promise.all([a.ready(), b.ready()]);
    await waitRunners((list) => list.length === 2, "both listed");
    const one = await trigger({ n: 1, holdMs: 600 });
    await waitRun(one, (r) => r.session?.state === "attached", "one attached");
    const two = await trigger({ n: 2, holdMs: 600 });
    await waitRun(two, (r) => r.session?.state === "attached", "two attached");
    const [oneDone, twoDone] = await Promise.all([
      waitRun(one, (r) => r.status === "completed", "one done"),
      waitRun(two, (r) => r.status === "completed", "two done"),
    ]);
    expect(new Set([oneDone.session?.instance, twoDone.session?.instance])).toEqual(new Set(["gpu-a", "gpu-b"]));
  });

  it("holds a pass with no runner and starts it when one connects", async () => {
    // The gpu app is registered from earlier tests; no runner is connected.
    const runId = await trigger({ n: 5 });
    const queued = await waitRun(runId, (r) => r.session?.state === "queued", "queued");
    expect(queued.session?.error).toMatch(/no connected runner/);
    const runner = startRunner({ instance: "gpu-late" });
    await runner.ready();
    const done = await waitRun(runId, (r) => r.status === "completed", "completed");
    expect(superjson.parse(done.output!)).toEqual({ squared: 25 });
    expect(done.session).toMatchObject({ instance: "gpu-late", pass: 1 });
  });

  it("gives a lost pass to the next runner", async () => {
    const dying = startRunner({ instance: "gpu-dying" });
    await dying.ready();
    const runId = await trigger({ n: 4, holdMs: 5_000 });
    await waitRun(runId, (r) => r.session?.state === "attached" && r.session.instance === "gpu-dying", "attached");
    await dying.close();
    const lost = await waitRun(runId, (r) => r.session?.state !== "attached", "no longer attached");
    expect(["lost", "queued", "failed"]).toContain(lost.session?.state);
    const next = startRunner({ instance: "gpu-next" });
    await next.ready();
    const done = await waitRun(runId, (r) => r.status === "completed", "completed", 30_000);
    expect(superjson.parse(done.output!)).toEqual({ squared: 16 });
    expect(done.session?.instance).toBe("gpu-next");
    expect(done.session?.pass).toBeGreaterThanOrEqual(2);
  });

  it("refuses an executor socket with a stale ticket", async () => {
    const runner = startRunner({ instance: "gpu-ticket" });
    await runner.ready();
    const runId = await trigger({ n: 6 });
    await waitRun(runId, (r) => r.status === "completed", "completed");
    const res = await SELF.fetch(`${BASE}/api/runs/${runId}/execute?pass=1&ticket=bad`, {
      headers: { Upgrade: "websocket" },
    });
    expect(res.status).toBe(409);
    const missing = await SELF.fetch(`${BASE}/api/runs/${runId}/execute?pass=1`, {
      headers: { Upgrade: "websocket" },
    });
    expect(missing.status).toBe(401);
  });
});
