/**
 * Runs whose task nothing serves, and how they come back.
 *
 * A "bad deploy" here is a task id missing from the fixture registry, and the
 * fix is putting it back: the registry is a plain object shared with the
 * engine classes, so adding a key is exactly what a deploy that registers the
 * task again looks like to the run and its queue. A fresh queue instance, the
 * other half of a deploy, is made by aborting the queue object.
 */
import { env, runInDurableObject } from "cloudflare:test";
import superjson from "superjson";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  appsDOName,
  queueDOName,
  runDOName,
  type AppManifest,
  type QueueStats,
  type RunId,
  type RunSnapshot,
  type TaskContext,
} from "../src/index";
import { appControl, appRegistry, counters, registry } from "./fixtures/worker";

declare module "cloudflare:test" {
  interface ProvidedEnv {
    RUNMILL_PENDING: DurableObjectNamespace;
    RUNMILL_APPS: DurableObjectNamespace;
  }
}

interface RunStub {
  getState(): Promise<RunSnapshot>;
  cancel(): Promise<{ canceled: boolean }>;
  dropAlarm(): Promise<boolean>;
  advanceClock(ms: number): Promise<void>;
}

interface QueueStub {
  enqueue(item: { env: string; queue: string; taskId: string; payload: string }): Promise<{ runId: RunId }>;
  stats(): Promise<QueueStats>;
  wakePendingVersion(args: { env: string; queue: string; taskIds: string[] }): Promise<number>;
}

let uniq = 0;
let testEnv = "";
const deployed: string[] = [];
beforeEach(() => {
  testEnv = `pv${++uniq}`;
});
afterEach(() => {
  // Leave the shared registry the way the other suites expect it.
  for (const id of deployed.splice(0)) delete registry[id];
});

const ns = () => env.RUNMILL_PENDING;
const stub = <T>(name: string) => ns().get(ns().idFromName(name)) as unknown as T;
const run = (runId: RunId) => stub<RunStub>(runDOName(testEnv, runId));
const queue = (name = "solo") => stub<QueueStub>(queueDOName(testEnv, name));

async function trigger(taskId: string, payload: unknown = null, queueName = "solo"): Promise<RunId> {
  const { runId } = await queue(queueName).enqueue({
    env: testEnv,
    queue: queueName,
    taskId,
    payload: superjson.stringify(payload),
  });
  return runId;
}

async function waitFor(
  runId: RunId,
  ok: (s: RunSnapshot) => boolean,
  what: string,
  timeoutMs = 15_000,
  read: (runId: RunId) => Promise<RunSnapshot> = (id) => run(id).getState()
): Promise<RunSnapshot> {
  const deadline = Date.now() + timeoutMs;
  let last: RunSnapshot | undefined;
  for (;;) {
    try {
      last = await read(runId);
      if (ok(last)) return last;
    } catch {
      // Not dispatched yet.
    }
    if (Date.now() > deadline) {
      throw new Error(`run ${runId} never reached ${what}; last status ${last?.status}`);
    }
    await new Promise((r) => setTimeout(r, 25));
  }
}

async function until<T>(read: () => Promise<T>, ok: (v: T) => boolean, what: string, timeoutMs = 15_000) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const v = await read();
    if (ok(v)) return v;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}: ${JSON.stringify(v)}`);
    await new Promise((r) => setTimeout(r, 25));
  }
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** A task with a recorded step on each side of a short sleep, counting each step. */
function stepsTask(id: string) {
  return {
    id,
    run: async (_p: null, { step, wait }: TaskContext) => {
      counters[`${id}.body`] = (counters[`${id}.body`] ?? 0) + 1;
      const a = await step.do("a", () => {
        counters[`${id}.a`] = (counters[`${id}.a`] ?? 0) + 1;
        return 1;
      });
      await wait.for(400);
      const b = await step.do("b", () => {
        counters[`${id}.b`] = (counters[`${id}.b`] ?? 0) + 1;
        return 2;
      });
      return a + b;
    },
  };
}

/** A task that runs one step and finishes, counting passes. */
function onePassTask(id: string) {
  return {
    id,
    run: async () => {
      counters[`${id}.body`] = (counters[`${id}.body`] ?? 0) + 1;
      return "done";
    },
  };
}

function deploy(def: { id: string; run: (...args: any[]) => unknown }) {
  registry[def.id] = def;
  deployed.push(def.id);
}

/**
 * Give the queue a fresh instance, the way a deploy does, without touching its
 * storage. The next call lands on a new instance running the same class.
 */
async function restartQueue(name = "solo") {
  await runInDurableObject(queue(name) as unknown as DurableObjectStub, async (_instance, state) => {
    try {
      state.abort("deploy");
    } catch {
      // abort() throws by design once it has scheduled the reset.
    }
  }).catch(() => {});
}

describe("a run whose task nothing serves", () => {
  it("gives its queue slot back and parks with a recheck ladder", async () => {
    const ghost = `ghost-${uniq}`;
    const parked = await trigger(ghost);
    const behind = await trigger("simple", { n: 3 });
    const snap = await waitFor(parked, (s) => s.status === "pending-version", "pending-version");
    // The run behind it on a one-slot queue is not held up any more.
    const done = await waitFor(behind, (s) => s.status === "completed", "completed");
    expect(superjson.parse(done.output!)).toBe(6);
    expect(snap.pendingVersion).toBeDefined();
    expect(snap.pendingVersion!.checks).toBeGreaterThanOrEqual(1);
    expect(snap.pendingVersion!.nextCheckAt).toBeGreaterThan(snap.pendingVersion!.since);
    const stats = await until(() => queue().stats(), (s) => s.executing === 0 && s.pending === 0, "an idle queue");
    expect(stats.parked).toBe(1);
    // The ladder keeps checking on its own while the task stays missing.
    const later = await waitFor(
      parked,
      (s) => (s.pendingVersion?.checks ?? 0) >= 3,
      "three checks"
    );
    expect(later.status).toBe("pending-version");
  });

  it("comes back on its own alarm once the task is deployed again, keeping its recorded steps", async () => {
    const id = `steps-${uniq}`;
    deploy(stepsTask(id));
    const runId = await trigger(id);
    await waitFor(runId, (s) => s.status === "waiting", "waiting");
    // The bad deploy: the task is gone when the sleep ends.
    delete registry[id];
    await waitFor(runId, (s) => s.status === "pending-version", "pending-version");
    expect(counters[`${id}.a`]).toBe(1);
    // The fix. Nothing touches the queue, so only the run's own ladder can
    // bring it back.
    deploy(stepsTask(id));
    const done = await waitFor(runId, (s) => s.status === "completed", "completed");
    expect(superjson.parse(done.output!)).toBe(3);
    expect(done.pendingVersion).toBeUndefined();
    expect(counters[`${id}.a`]).toBe(1);
    expect(counters[`${id}.b`]).toBe(1);
    await until(
      () => queue().stats(),
      (s) => s.pending + s.executing + s.parked === 0,
      "the queue to let go of the run"
    );
  });

  it("is put back in line at once by a queue that restarts on code registering the task", async () => {
    const id = `restart-${uniq}`;
    const runId = await trigger(id);
    await waitFor(runId, (s) => s.status === "pending-version", "pending-version");
    // Take the run's own ladder away, so the queue is the only way back.
    await run(runId).dropAlarm();
    deploy(onePassTask(id));
    // The same queue instance has already looked once, so traffic alone does
    // not move the run: the check belongs to a fresh instance.
    await trigger("simple", { n: 1 });
    await sleep(300);
    expect((await run(runId).getState()).status).toBe("pending-version");

    await restartQueue();
    await trigger("simple", { n: 2 });
    const done = await waitFor(runId, (s) => s.status === "completed", "completed");
    expect(superjson.parse(done.output!)).toBe("done");
    expect(counters[`${id}.body`]).toBe(1);
  });

  it("runs once when every wake path races for it", async () => {
    const id = `race-${uniq}`;
    const runId = await trigger(id);
    await waitFor(runId, (s) => s.status === "pending-version", "pending-version");
    deploy(onePassTask(id));
    const results = await Promise.all([
      queue().wakePendingVersion({ env: testEnv, queue: "solo", taskIds: [id] }),
      queue().wakePendingVersion({ env: testEnv, queue: "solo", taskIds: [id] }),
      run(runId).advanceClock(1),
      queue().wakePendingVersion({ env: testEnv, queue: "solo", taskIds: [id] }),
    ]);
    // The item moves at most once however many callers ask.
    expect((results[0] as number) + (results[1] as number) + (results[3] as number)).toBeLessThanOrEqual(1);
    await waitFor(runId, (s) => s.status === "completed", "completed");
    await sleep(500);
    expect(counters[`${id}.body`]).toBe(1);
    expect(await queue().wakePendingVersion({ env: testEnv, queue: "solo", taskIds: [id] })).toBe(0);
    await until(
      () => queue().stats(),
      (s) => s.pending + s.executing + s.parked === 0,
      "an empty queue"
    );
  });

  it("stops checking on its own after the horizon, and a deploy its queue sees still wakes it", async () => {
    const id = `horizon-${uniq}`;
    const runId = await trigger(id);
    const dormant = await waitFor(
      runId,
      (s) => s.status === "pending-version" && s.pendingVersion !== undefined && s.pendingVersion.nextCheckAt === undefined,
      "the end of the ladder",
      15_000
    );
    const checks = dormant.pendingVersion!.checks;
    // The giveUp window is three seconds of a 300ms ladder capped at 600ms.
    expect(checks).toBeGreaterThanOrEqual(5);
    expect(checks).toBeLessThanOrEqual(10);
    await sleep(1_500);
    const still = await run(runId).getState();
    expect(still.pendingVersion!.checks).toBe(checks);
    const alarm = await runInDurableObject(
      run(runId) as unknown as DurableObjectStub,
      async (_instance, state) => state.storage.getAlarm()
    );
    expect(alarm).toBeNull();

    deploy(onePassTask(id));
    await restartQueue();
    await trigger("simple", { n: 1 });
    await waitFor(runId, (s) => s.status === "completed", "completed");
  });

  it("cancels cleanly, frees its queue item, and stays canceled when the task returns", async () => {
    const id = `cancel-${uniq}`;
    const runId = await trigger(id);
    await waitFor(runId, (s) => s.status === "pending-version", "pending-version");
    expect((await run(runId).cancel()).canceled).toBe(true);
    const canceled = await run(runId).getState();
    expect(canceled.status).toBe("canceled");
    expect(canceled.pendingVersion).toBeUndefined();
    await until(
      () => queue().stats(),
      (s) => s.pending + s.executing + s.parked === 0,
      "the queue item to go"
    );
    deploy(onePassTask(id));
    await restartQueue();
    await trigger("simple", { n: 1 });
    await sleep(800);
    expect((await run(runId).getState()).status).toBe("canceled");
    expect(counters[`${id}.body`]).toBeUndefined();
  });
});

describe("an app that serves the task registers", () => {
  const appsNs = () => env.RUNMILL_APPS;
  const appStub = <T>(name: string) => appsNs().get(appsNs().idFromName(name)) as unknown as T;
  const manifest = (): AppManifest => ({
    version: 1,
    app: "bots",
    url: "https://bots.test/api/runmill",
    deploymentId: "dpl_test",
    tasks: Object.keys(appRegistry).map((id) => ({
      id,
      kind: "task" as const,
      queue: id === "app-observant" ? "app-q" : id,
      hasSchema: false,
      retry: appRegistry[id]!.retry,
    })),
    queues: { "app-q": { concurrency: 2 } },
  });

  it("wakes the runs of its tasks through their queue, once", async () => {
    appControl.mode = "normal";
    appControl.calls = [];
    appControl.ns = appsNs();
    const q = appStub<QueueStub>(queueDOName(testEnv, "app-q"));
    const { runId } = await q.enqueue({
      env: testEnv,
      queue: "app-q",
      taskId: "app-observant",
      payload: superjson.stringify({ n: 4 }),
    });
    const read = (id: RunId) => appStub<RunStub>(runDOName(testEnv, id)).getState();
    await waitFor(runId, (s) => s.status === "pending-version", "pending-version", 15_000, read);
    const hub = appStub<{
      registerApp(args: { env: string; manifest: AppManifest }): Promise<{ changed: boolean }>;
    }>(appsDOName(testEnv));
    expect((await hub.registerApp({ env: testEnv, manifest: manifest() })).changed).toBe(true);
    // What the Worker's registration route does for every queue the app's
    // tasks use. A queue that holds nothing for these tasks moves nothing.
    expect(await q.wakePendingVersion({ env: testEnv, queue: "app-q", taskIds: ["app-observant"] })).toBe(1);
    expect(await q.wakePendingVersion({ env: testEnv, queue: "app-q", taskIds: ["app-observant"] })).toBe(0);
    const done = await waitFor(runId, (s) => s.status === "completed", "completed", 15_000, read);
    expect(superjson.parse(done.output!)).toEqual({ doubled: 8 });
    expect(appControl.calls.filter((c) => c.runId === runId)).toHaveLength(1);
  });
});
