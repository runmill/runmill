/**
 * The pre-deploy check over HTTP, and an app registration bringing back the
 * runs that parked because nothing served their task.
 *
 * The engine suite covers the grouping, the live-run directory, and the wake
 * paths on the objects themselves; these cover the route, its filter and
 * auth, and the Worker's half of an app registration.
 */
import { env, SELF } from "cloudflare:test";
import superjson from "superjson";
import { describe, expect, it } from "vitest";
import { queueDOName, retryDOCall, type PreflightReport, type RunId, type RunSnapshot } from "@runmill/engine";
import { appHandler } from "./fixtures/worker";

declare module "cloudflare:test" {
  interface ProvidedEnv {
    RUNMILL: DurableObjectNamespace;
    RUNMILL_ENV: string;
  }
}

const BASE = "https://app/admin/runmill";
const AUTH = { Authorization: "Bearer rm_test_key" };
const api = (path: string, init: RequestInit = {}) =>
  SELF.fetch(`${BASE}${path}`, { ...init, headers: { ...AUTH, ...(init.headers ?? {}) } });

async function until<T>(read: () => Promise<T>, ok: (v: T) => boolean, what: string): Promise<T> {
  const deadline = Date.now() + 25_000;
  let last: T | undefined;
  for (;;) {
    try {
      last = await read();
      if (ok(last)) return last;
    } catch {
      // Not there yet.
    }
    if (Date.now() > deadline) throw new Error(`${what} never happened; last ${JSON.stringify(last)}`);
    await new Promise((r) => setTimeout(r, 50));
  }
}

const runState = async (runId: string): Promise<RunSnapshot> => {
  const res = await api(`/api/runs/${runId}`);
  if (!res.ok) throw new Error(`run ${runId}: ${res.status}`);
  return ((await res.json()) as { run: RunSnapshot }).run;
};

const preflight = async (query = ""): Promise<PreflightReport> => {
  const res = await api(`/api/preflight${query}`);
  expect(res.status).toBe(200);
  return (await res.json()) as PreflightReport;
};

describe("GET /api/preflight", () => {
  it("needs the admin key", async () => {
    const res = await SELF.fetch(`${BASE}/api/preflight`);
    expect(res.status).toBe(401);
  });

  it("counts a parked run on its task, filtered by task", async () => {
    const triggered = await api("/api/tasks/onboarding-drip/trigger", {
      method: "POST",
      body: JSON.stringify({ payload: { userId: "preflight" } }),
    });
    const { runId } = (await triggered.json()) as { runId: string };
    await until(() => runState(runId), (r) => r.status === "waiting", "the drip to park");

    const report = await preflight("?task=onboarding-drip");
    expect(report.env).toBe(env.RUNMILL_ENV);
    expect(report.tasks.map((t) => t.taskId)).toEqual(["onboarding-drip"]);
    const drip = report.tasks[0]!;
    expect(drip.inFlight).toBeGreaterThanOrEqual(1);
    expect(drip.waiting).toBeGreaterThanOrEqual(1);
    // The two-day sleep is the longest wait the task has to go.
    expect(drip.lastResumeAt! - report.checkedAt).toBeGreaterThan(47 * 3_600_000);
    expect(report.objects).toBeGreaterThanOrEqual(1);

    // Repeated and comma-separated filters both narrow the same way.
    const both = await preflight("?task=onboarding-drip,no-such-task&task=also-missing");
    expect(both.tasks.map((t) => t.taskId)).toEqual(["onboarding-drip"]);
    const none = await preflight("?task=no-such-task");
    expect(none.tasks).toEqual([]);
    expect(none.totals.inFlight).toBe(0);
  });
});

describe("an app registration", () => {
  it("puts the runs of the tasks it serves back in line", async () => {
    // Nothing serves app-echo once the app is gone. The trigger route refuses
    // an unknown task, so the run is enqueued the way a run already queued
    // before the app went away would be.
    await api("/api/apps/bots", { method: "DELETE" });
    // A fresh stub per attempt: the pool may swap the object's module between
    // files, which invalidates a stub taken before.
    const { runId } = await retryDOCall(() => {
      const queue = env.RUNMILL.get(env.RUNMILL.idFromName(queueDOName(env.RUNMILL_ENV, "app-lane"))) as unknown as {
        enqueue(item: { env: string; queue: string; taskId: string; payload: string }): Promise<{ runId: RunId }>;
      };
      return queue.enqueue({
        env: env.RUNMILL_ENV,
        queue: "app-lane",
        taskId: "app-echo",
        payload: superjson.stringify({ text: "came back" }),
      });
    });
    const parked = await until(() => runState(runId), (r) => r.status === "pending-version", "pending-version");
    expect(parked.pendingVersion?.nextCheckAt).toBeGreaterThan(Date.now());

    // It never ran, so the check leaves it out of the runs in flight.
    const before = await preflight("?task=app-echo");
    expect(before.tasks[0]).toMatchObject({ taskId: "app-echo", inFlight: 0, notStarted: 1 });

    // The run's own first check is a minute out, so only the registration
    // can bring it back inside this test.
    const registered = await api("/api/apps", {
      method: "PUT",
      body: JSON.stringify({ manifest: appHandler.manifest() }),
    });
    expect(registered.status).toBe(200);
    const done = await until(() => runState(runId), (r) => r.status === "completed", "completed");
    expect(superjson.parse(done.output!)).toEqual({ echoed: "CAME BACK" });
    expect(done.pendingVersion).toBeUndefined();
  });
});
