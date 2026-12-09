/**
 * Runs whose task nothing serves, and how they come back.
 *
 * A "bad deploy" here is a task id missing from the fixture registry, and the
 * fix is putting it back: the registry is a plain object shared with the
 * engine classes, so adding a key is exactly what a deploy that registers the
 * task again looks like to the run and its queue. A fresh queue instance, the
 * other half of a deploy, is made by aborting the queue object.
 *
 * The check ladder in this namespace is minutes long and on the run's clock,
 * so no check happens by itself while a test runs: `advanceClock` on the run
 * is its alarm firing, one check per call.
 */
import { env, runInDurableObject } from "cloudflare:test";
import superjson from "superjson";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  appsDOName,
  queueDOName,
  runDOName,
  type AppManifest,
  type AppRecord,
  type QueueStats,
  type RunChildRef,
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
  children(): Promise<RunChildRef[]>;
}

interface QueueStub {
  enqueue(item: {
    env: string;
    queue: string;
    taskId: string;
    payload: string;
    concurrencyKey?: string;
  }): Promise<{ runId: RunId }>;
  stats(): Promise<QueueStats>;
  pauseQueue(): Promise<QueueStats>;
  resumeQueue(): Promise<QueueStats>;
  wakePendingVersion(args: { env: string; queue: string; taskIds: string[] }): Promise<number>;
}

const FIRST_CHECK = 60_000;
const MAX_CHECK = 240_000;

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

async function trigger(
  taskId: string,
  payload: unknown = null,
  queueName = "solo",
  concurrencyKey?: string
): Promise<RunId> {
  const { runId } = await queue(queueName).enqueue({
    env: testEnv,
    queue: queueName,
    taskId,
    payload: superjson.stringify(payload),
    concurrencyKey,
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

/** A task with a recorded step on each side of an hour's sleep, counting each step. */
function stepsTask(id: string) {
  return {
    id,
    run: async (_p: null, { step, wait }: TaskContext) => {
      counters[`${id}.body`] = (counters[`${id}.body`] ?? 0) + 1;
      const a = await step.do("a", () => {
        counters[`${id}.a`] = (counters[`${id}.a`] ?? 0) + 1;
        return 1;
      });
      await wait.for("1h");
      const b = await step.do("b", () => {
        counters[`${id}.b`] = (counters[`${id}.b`] ?? 0) + 1;
        return 2;
      });
      return a + b;
    },
  };
}

/** A task that runs one pass and finishes, counting passes. */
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

/** A run that slept through a deploy that removed its task: parked, with steps recorded. */
async function strandMidSleep(id: string, queueName = "solo"): Promise<RunId> {
  deploy(stepsTask(id));
  const runId = await trigger(id, null, queueName);
  await waitFor(runId, (s) => s.status === "waiting", "waiting");
  delete registry[id];
  await run(runId).advanceClock(3_600_000 + 1_000);
  await waitFor(runId, (s) => s.status === "pending-version", "pending-version");
  return runId;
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

/** The queue's items of one task, by state, read from its storage. */
async function items(taskId: string, name = "solo") {
  return runInDurableObject(queue(name) as unknown as DurableObjectStub, async (_instance, state) => {
    const rows = state.storage.sql
      .exec(`SELECT run_id, state, pending_version, parked_at FROM queue_item WHERE task_id = ?`, taskId)
      .toArray() as Array<{ run_id: string; state: string; pending_version: number | null; parked_at: number | null }>;
    return {
      rows,
      pending: rows.filter((r) => r.state === "pending").length,
      parked: rows.filter((r) => r.state === "parked" && r.pending_version === 1).length,
      executing: rows.filter((r) => r.state === "executing").length,
    };
  });
}

/** Whether a run object holds any state at all. */
async function exists(runId: RunId): Promise<boolean> {
  return runInDurableObject(run(runId) as unknown as DurableObjectStub, async (_instance, state) => {
    const tables = state.storage.sql
      .exec(`SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'run'`)
      .toArray();
    if (tables.length === 0) return false;
    return state.storage.sql.exec(`SELECT 1 FROM run`).toArray().length > 0;
  });
}

describe("a run whose task nothing serves", () => {
  it("gives its queue slot back and parks with a check ladder", async () => {
    const ghost = `ghost-${uniq}`;
    const parked = await trigger(ghost);
    const behind = await trigger("simple", { n: 3 });
    const snap = await waitFor(parked, (s) => s.status === "pending-version", "pending-version");
    // The run behind it on a one-slot queue is not held up.
    const done = await waitFor(behind, (s) => s.status === "completed", "completed");
    expect(superjson.parse(done.output!)).toBe(6);
    expect(snap.pendingVersion).toEqual({
      since: snap.pendingVersion!.since,
      checks: 1,
      nextCheckAt: snap.pendingVersion!.since + FIRST_CHECK,
    });
    const stats = await until(() => queue().stats(), (s) => s.executing === 0 && s.pending === 0, "an idle queue");
    expect(stats.parked).toBe(1);
  });

  it("checks cheaply: a check that finds nothing changed writes the ladder and the alarm, nothing else", async () => {
    const ghost = `cheap-${uniq}`;
    const runId = await trigger(ghost);
    await waitFor(runId, (s) => s.status === "pending-version", "pending-version");
    const readRun = () =>
      runInDurableObject(run(runId) as unknown as DurableObjectStub, async (_instance, state) => ({
        updatedAt: state.storage.sql.exec(`SELECT updated_at FROM run`).one().updated_at,
        indexAt: state.storage.sql.exec(`SELECT value FROM _rm_meta WHERE key = 'index_at'`).one().value,
        alarm: await state.storage.getAlarm(),
      }));
    const before = await readRun();
    const itemBefore = await items(ghost);

    await run(runId).advanceClock(FIRST_CHECK);
    const snap = await run(runId).getState();
    expect(snap.pendingVersion!.checks).toBe(2);
    expect(snap.pendingVersion!.nextCheckAt! - snap.pendingVersion!.since).toBeGreaterThanOrEqual(
      FIRST_CHECK + 2 * FIRST_CHECK
    );
    const after = await readRun();
    // The run row, its index row, and its queue item are as they were.
    expect(after.updatedAt).toBe(before.updatedAt);
    expect(after.indexAt).toBe(before.indexAt);
    expect(await items(ghost)).toEqual(itemBefore);
    // The next check is armed, two minutes out in real time.
    expect(after.alarm! - Date.now()).toBeGreaterThan(2 * FIRST_CHECK - 5_000);
    expect(after.alarm! - Date.now()).toBeLessThanOrEqual(2 * FIRST_CHECK);
  });

  it("comes back on its own check once the task is deployed again, keeping its recorded steps", async () => {
    const id = `steps-${uniq}`;
    const runId = await strandMidSleep(id);
    expect(counters[`${id}.a`]).toBe(1);
    // The fix. Nothing touches the queue, so only the run's own check can
    // bring it back.
    deploy(stepsTask(id));
    await run(runId).advanceClock(FIRST_CHECK);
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
      run(runId).advanceClock(FIRST_CHECK),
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

  it("stops checking on its own at the horizon, after a known number of checks, and a deploy its queue sees still wakes it", async () => {
    const id = `horizon-${uniq}`;
    const runId = await trigger(id);
    await waitFor(runId, (s) => s.status === "pending-version", "pending-version");
    // Each advance is one alarm, and each is at least the longest interval,
    // so each is exactly one check: at 0, 4, 8, 12 and 16 minutes on the
    // run's clock. The last is past the 15-minute horizon and arms nothing.
    const ladder: Array<{ checks: number; armed: boolean }> = [];
    for (let i = 0; i < 4; i++) {
      await run(runId).advanceClock(MAX_CHECK);
      const info = (await run(runId).getState()).pendingVersion!;
      ladder.push({ checks: info.checks, armed: info.nextCheckAt !== undefined });
    }
    expect(ladder).toEqual([
      { checks: 2, armed: true },
      { checks: 3, armed: true },
      { checks: 4, armed: true },
      { checks: 5, armed: false },
    ]);
    const alarm = await runInDurableObject(
      run(runId) as unknown as DurableObjectStub,
      async (_instance, state) => state.storage.getAlarm()
    );
    expect(alarm).toBeNull();
    // With no alarm, time passing does nothing.
    await run(runId).advanceClock(MAX_CHECK);
    expect((await run(runId).getState()).pendingVersion!.checks).toBe(5);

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

describe("the queue holds back a missing task's other items", () => {
  it("keeps later items as queue rows with no run object, and lets other tasks through", async () => {
    const ghost = `gated-${uniq}`;
    const marker = await trigger(ghost, null, "spare");
    await waitFor(marker, (s) => s.status === "pending-version", "pending-version");
    // The run says pending-version a moment before its release reaches the
    // queue, and only a parked item holds the task back.
    await until(() => items(ghost, "spare"), (q) => q.parked === 1, "the parked item");
    const held: RunId[] = [];
    for (let i = 0; i < 5; i++) held.push(await trigger(ghost, null, "spare"));
    // Another task on the same queue and lane runs as usual.
    const other = await trigger("simple", { n: 5 }, "spare");
    await waitFor(other, (s) => s.status === "completed", "completed");
    await sleep(300);
    expect(await items(ghost, "spare")).toMatchObject({ pending: 5, parked: 1, executing: 0 });
    for (const runId of held) expect(await exists(runId)).toBe(false);

    // The marker's own check finds the task back, and every held item goes
    // with it.
    deploy(onePassTask(ghost));
    await run(marker).advanceClock(FIRST_CHECK);
    for (const runId of [marker, ...held]) await waitFor(runId, (s) => s.status === "completed", "completed");
    expect(counters[`${ghost}.body`]).toBe(6);
  });

  it("is not stranded when the parked run is canceled: the next held item takes its place", async () => {
    // One slot, so the cancel lets exactly one held item through.
    const ghost = `strand-${uniq}`;
    const marker = await trigger(ghost);
    await waitFor(marker, (s) => s.status === "pending-version", "pending-version");
    await until(() => items(ghost), (q) => q.parked === 1, "the parked item");
    for (let i = 0; i < 3; i++) await trigger(ghost);
    await until(() => items(ghost), (q) => q.pending === 3 && q.parked === 1, "three held");

    await run(marker).cancel();
    const after = await until(
      () => items(ghost),
      (q) => q.parked === 1 && q.pending === 2 && q.executing === 0,
      "a new parked run and two held"
    );
    const next = after.rows.find((r) => r.state === "parked")!.run_id as RunId;
    expect(next).not.toBe(marker);
    await waitFor(next, (s) => s.status === "pending-version", "pending-version");

    deploy(onePassTask(ghost));
    await run(next).advanceClock(FIRST_CHECK);
    await until(() => items(ghost), (q) => q.rows.length === 0, "every item settled");
    expect(counters[`${ghost}.body`]).toBe(3);
  });

  it("holds the task in every lane and no other work in any lane, for a task with concurrency keys", async () => {
    const ghost = `keyed-${uniq}`;
    const marker = await trigger(ghost, null, "keyed", "a");
    await waitFor(marker, (s) => s.status === "pending-version", "pending-version");
    await until(() => items(ghost, "keyed"), (q) => q.parked === 1, "the parked item");
    const heldB = await trigger(ghost, null, "keyed", "b");
    // Each lane admits one run at a time. Neither the parked run nor the held
    // one occupies a lane, so other work in both lanes goes through.
    const inA = await trigger("simple", { n: 1 }, "keyed", "a");
    const inB = await trigger("simple", { n: 2 }, "keyed", "b");
    await waitFor(inA, (s) => s.status === "completed", "completed");
    await waitFor(inB, (s) => s.status === "completed", "completed");
    expect(await items(ghost, "keyed")).toMatchObject({ pending: 1, parked: 1 });
    expect(await exists(heldB)).toBe(false);

    deploy(onePassTask(ghost));
    await run(marker).advanceClock(FIRST_CHECK);
    const done = await waitFor(heldB, (s) => s.status === "completed", "completed");
    expect(done.concurrencyKey).toBe("b");
    await waitFor(marker, (s) => s.status === "completed", "completed");
  });
});

describe("waking a run whose task is back goes through admission", () => {
  it("waits for a paused queue to resume", async () => {
    const id = `paused-${uniq}`;
    const runId = await trigger(id);
    await waitFor(runId, (s) => s.status === "pending-version", "pending-version");
    await queue().pauseQueue();
    deploy(onePassTask(id));
    await run(runId).advanceClock(FIRST_CHECK);
    // Back in line, and held there by the pause.
    await until(() => items(id), (q) => q.pending === 1, "the item back in line");
    await sleep(500);
    expect((await run(runId).getState()).status).toBe("pending-version");
    expect(counters[`${id}.body`]).toBeUndefined();

    await queue().resumeQueue();
    await waitFor(runId, (s) => s.status === "completed", "completed");
    expect(counters[`${id}.body`]).toBe(1);
  });
});

describe("runs that park for their task wherever they came from", () => {
  it("a run on a queue other than its task's default comes back through that queue", async () => {
    const id = `override-${uniq}`;
    const runId = await strandMidSleep(id, "spare");
    deploy(stepsTask(id));
    await restartQueue("spare");
    await trigger("simple", { n: 1 }, "spare");
    const done = await waitFor(runId, (s) => s.status === "completed", "completed");
    expect(superjson.parse(done.output!)).toBe(3);
  });

  it("a child its parent waits on comes back, and the parent finishes", async () => {
    const child = `pv-child-${uniq}`;
    const parent = `pv-parent-${uniq}`;
    deploy(stepsTask(child));
    deploy({
      id: parent,
      run: async (_p: null, ctx: TaskContext) => {
        const result = await ctx.triggerAndWait(child, null);
        return result.ok ? `parent:${String(result.output)}` : "parent:failed";
      },
    });
    const parentId = await trigger(parent);
    const kids = await until(() => run(parentId).children(), (c) => c.length === 1, "the child");
    const childId = kids[0]!.runId;
    await waitFor(childId, (s) => s.status === "waiting", "the child waiting");
    delete registry[child];
    await run(childId).advanceClock(3_600_000 + 1_000);
    await waitFor(childId, (s) => s.status === "pending-version", "pending-version");
    expect((await run(parentId).getState()).status).toBe("waiting");

    deploy(stepsTask(child));
    await run(childId).advanceClock(FIRST_CHECK);
    const done = await waitFor(parentId, (s) => s.status === "completed", "the parent completed");
    expect(superjson.parse(done.output!)).toBe("parent:3");
  });

  it("batch members come back together when one of them finds the task", async () => {
    const member = `pv-member-${uniq}`;
    const parent = `pv-batch-${uniq}`;
    deploy(stepsTask(member));
    deploy({
      id: parent,
      run: async (_p: null, ctx: TaskContext) => {
        const result = await ctx.batchTriggerAndWait([
          { taskId: member, payload: null },
          { taskId: member, payload: null },
        ]);
        return result.succeeded;
      },
    });
    const parentId = await trigger(parent);
    const kids = await until(() => run(parentId).children(), (c) => c.length === 2, "both members");
    for (const kid of kids) await waitFor(kid.runId, (s) => s.status === "waiting", "a member waiting");
    delete registry[member];
    for (const kid of kids) {
      await run(kid.runId).advanceClock(3_600_000 + 1_000);
      await waitFor(kid.runId, (s) => s.status === "pending-version", "pending-version");
    }

    deploy(stepsTask(member));
    // One member's check is enough: the queue moves every item of the task.
    await run(kids[0]!.runId).advanceClock(FIRST_CHECK);
    for (const kid of kids) await waitFor(kid.runId, (s) => s.status === "completed", "a member completed");
    const done = await waitFor(parentId, (s) => s.status === "completed", "the parent completed");
    expect(superjson.parse(done.output!)).toBe(2);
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
  type Hub = {
    registerApp(args: { env: string; manifest: AppManifest }): Promise<{ changed: boolean; owed?: string }>;
    settleApp(args: { env: string; app: string; owed: string }): Promise<void>;
    listApps(args: { env: string }): Promise<AppRecord[]>;
  };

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
    const hub = appStub<Hub>(appsDOName(testEnv));
    expect((await hub.registerApp({ env: testEnv, manifest: manifest() })).changed).toBe(true);
    // The queue half of what the Worker's registration route does for every
    // queue the app's tasks use; the route itself is covered in the SDK suite.
    expect(await q.wakePendingVersion({ env: testEnv, queue: "app-q", taskIds: ["app-observant"] })).toBe(1);
    expect(await q.wakePendingVersion({ env: testEnv, queue: "app-q", taskIds: ["app-observant"] })).toBe(0);
    const done = await waitFor(runId, (s) => s.status === "completed", "completed", 15_000, read);
    expect(superjson.parse(done.output!)).toEqual({ doubled: 8 });
    expect(appControl.calls.filter((c) => c.runId === runId)).toHaveLength(1);
  });

  it("keeps handing a changed registration's steps to every retry until they are confirmed", async () => {
    const hub = appStub<Hub>(appsDOName(testEnv));
    const first = await hub.registerApp({ env: testEnv, manifest: manifest() });
    expect(first.changed).toBe(true);
    expect(first.owed).toBeDefined();
    // The steps after the first call failed, so nothing confirmed them. The
    // retry sends the same manifest, which is no longer a change, and is
    // still told the steps are owed.
    const retry = await hub.registerApp({ env: testEnv, manifest: manifest() });
    expect(retry).toEqual({ changed: false, owed: first.owed });
    expect((await hub.listApps({ env: testEnv }))[0]!.settling).toBe(true);

    // A newer change replaces the debt, and an older confirmation does not
    // clear it.
    const changed = await hub.registerApp({ env: testEnv, manifest: { ...manifest(), deploymentId: "dpl_2" } });
    expect(changed.owed).not.toBe(first.owed);
    await hub.settleApp({ env: testEnv, app: "bots", owed: first.owed! });
    expect((await hub.registerApp({ env: testEnv, manifest: { ...manifest(), deploymentId: "dpl_2" } })).owed).toBe(
      changed.owed
    );
    await hub.settleApp({ env: testEnv, app: "bots", owed: changed.owed! });
    expect(await hub.registerApp({ env: testEnv, manifest: { ...manifest(), deploymentId: "dpl_2" } })).toEqual({
      changed: false,
    });
    expect((await hub.listApps({ env: testEnv }))[0]!.settling).toBeUndefined();
  });

  it("asks a queue shard that never held work without creating it", async () => {
    const untouched = appStub<QueueStub>(queueDOName(testEnv, "never-used#3"));
    expect(await untouched.wakePendingVersion({ env: testEnv, queue: "never-used#3", taskIds: ["x"] })).toBe(0);
    const tables = await runInDurableObject(untouched as unknown as DurableObjectStub, async (_instance, state) =>
      state.storage.sql.exec(`SELECT name FROM sqlite_master`).toArray()
    );
    expect(tables).toEqual([]);
  });
});
