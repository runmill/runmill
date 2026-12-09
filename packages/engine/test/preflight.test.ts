/**
 * The pre-deploy check, read from the queue shards.
 *
 * Every run that has not settled holds an item on its queue shard, and the
 * run tells the queue the code it last ran on whenever it parks. These tests
 * check that every kind of unsettled run is counted where it belongs, that
 * the queue directory reaches a queue nothing configures any more, and that a
 * check reads nothing it should not.
 */
import { env, runInDurableObject } from "cloudflare:test";
import superjson from "superjson";
import { beforeEach, describe, expect, it } from "vitest";
import {
  mergePreflightReports,
  newRunId,
  preflightQueues,
  queueDirDOName,
  queueDOName,
  runDOName,
  setTestEnvOverride,
  type PreflightReport,
  type QueueStats,
  type RunId,
  type RunSnapshot,
  type TaskContext,
} from "../src/index";
import { deployedShape, registry } from "./fixtures/worker";

declare module "cloudflare:test" {
  interface ProvidedEnv {
    RUNMILL_PENDING: DurableObjectNamespace;
  }
}

interface RunStub {
  getState(): Promise<RunSnapshot>;
  advanceClock(ms: number): Promise<void>;
}

interface QueueStub {
  enqueue(item: {
    env: string;
    queue: string;
    taskId: string;
    payload: string;
    runId?: RunId;
    delay?: number;
  }): Promise<{ runId: RunId }>;
  pauseQueue(): Promise<QueueStats>;
}

interface QueueDirStub {
  queueDirList(args: { env: string }): Promise<string[]>;
}

const HOUR = 3_600_000;
let uniq = 0;
let testEnv = "";
let vars: Record<string, unknown> = {};
beforeEach(() => {
  testEnv = `pf${++uniq}`;
  vars = {};
  setTestEnvOverride(testEnv, vars);
});

const ns = () => env.RUNMILL_PENDING;
const stub = <T>(name: string) => ns().get(ns().idFromName(name)) as unknown as T;
const run = (runId: RunId) => stub<RunStub>(runDOName(testEnv, runId));
const queue = (name: string) => stub<QueueStub>(queueDOName(testEnv, name));

/** "Deploy" a Worker version: every pass after this reads it. */
const version = (id: string, tag = "") => {
  vars.CF_VERSION_METADATA = { id, tag, timestamp: "" };
};

async function trigger(
  taskId: string,
  payload: unknown = null,
  opts: { queue?: string; runId?: RunId; delay?: number } = {}
): Promise<RunId> {
  const name = opts.queue ?? "pf";
  const res = await queue(name).enqueue({
    env: testEnv,
    queue: name,
    taskId,
    payload: superjson.stringify(payload),
    runId: opts.runId,
    delay: opts.delay,
  });
  return res.runId;
}

async function waitFor(runId: RunId, ok: (s: RunSnapshot) => boolean, what: string): Promise<RunSnapshot> {
  const deadline = Date.now() + 15_000;
  let last: RunSnapshot | undefined;
  for (;;) {
    try {
      last = await run(runId).getState();
      if (ok(last)) return last;
    } catch {
      // Not dispatched yet.
    }
    if (Date.now() > deadline) throw new Error(`run ${runId} never reached ${what}; last ${last?.status}`);
    await new Promise((r) => setTimeout(r, 25));
  }
}

/** Every shard the environment's queue directory lists. */
const listed = () => stub<QueueDirStub>(queueDirDOName(testEnv)).queueDirList({ env: testEnv });

/** One check over every listed shard, the way the SDK pages it, one shard a page. */
async function check(taskIds?: string[]): Promise<PreflightReport> {
  const shards = await listed();
  const pages = await Promise.all(
    shards.map((key) => preflightQueues(ns(), { env: testEnv, shardKeys: [key], taskIds }))
  );
  return pages.length === 0
    ? preflightQueues(ns(), { env: testEnv, shardKeys: [], taskIds })
    : mergePreflightReports(pages);
}

// Tasks are registered under unique ids and never removed: the registry is
// shared, and a leftover id with a fresh number harms nobody.
const sleeperId = "pf-sleeper";
registry[sleeperId] = {
  id: sleeperId,
  run: async (_p: null, { step, wait }: TaskContext) => {
    await step.do("a", () => 1);
    await wait.for("1h");
    return 2;
  },
};
const tokenId = "pf-token";
registry[tokenId] = {
  id: tokenId,
  run: async (payload: { token: string }, { step, wait }: TaskContext) => {
    await step.do("a", () => 1);
    return wait.forToken({ id: payload.token });
  },
};

describe("the pre-deploy check", () => {
  it("groups unsettled runs by task, state and version, counts drift, and counts what has not started apart", async () => {
    version("v1", "release-1");
    const sleepers = [await trigger(sleeperId), await trigger(sleeperId)];
    for (const id of sleepers) await waitFor(id, (s) => s.status === "waiting", "waiting");

    // A run whose task changed shape under it: it drifts on its second pass
    // and parks again, still in flight.
    const driftRun = newRunId();
    const key = `${testEnv}:${driftRun}`;
    deployedShape.set(key, "v1");
    await trigger("drift-shape", { key }, { runId: driftRun });
    await waitFor(driftRun, (s) => s.status === "waiting", "waiting");
    version("v2");
    deployedShape.set(key, "v2");
    await run(driftRun).advanceClock(HOUR + 1_000);
    await waitFor(driftRun, (s) => s.status === "waiting" && (s.drift?.length ?? 0) > 0, "drifted and waiting");

    const tokenRun = await trigger(tokenId, { token: `tok-${uniq}` });
    await waitFor(tokenRun, (s) => s.status === "waiting", "waiting");

    // Parked before its first pass: nothing recorded, so safe under any change.
    const ghost = await trigger(`pf-ghost-${uniq}`);
    await waitFor(ghost, (s) => s.status === "pending-version", "pending-version");
    // Queued with a delay, so never dispatched: no run object, still a run.
    await trigger(sleeperId, null, { delay: HOUR });

    // Settled runs are not counted at all.
    const finished = await trigger("simple", { n: 1 });
    await waitFor(finished, (s) => s.status === "completed", "completed");

    const report = await check();
    const byTask = new Map(report.tasks.map((t) => [t.taskId, t]));

    const sleeping = byTask.get(sleeperId)!;
    expect(sleeping).toMatchObject({ inFlight: 2, waiting: 2, running: 0, drifted: 0, openWaits: 0, notStarted: 1 });
    expect(sleeping.versions).toEqual([{ version: "v1", tag: "release-1", runs: 2, drifted: 0 }]);
    // An hour out, give or take the time the test took.
    expect(sleeping.lastResumeAt! - report.checkedAt).toBeGreaterThan(HOUR - 60_000);
    expect(sleeping.lastResumeAt! - report.checkedAt).toBeLessThanOrEqual(HOUR);

    const drifted = byTask.get("drift-shape")!;
    expect(drifted).toMatchObject({ inFlight: 1, drifted: 1 });
    expect(drifted.versions).toEqual([{ version: "v2", runs: 1, drifted: 1 }]);

    // A token with no timeout has no end, so it is reported by how long it
    // has already waited.
    const tokens = byTask.get(tokenId)!;
    expect(tokens).toMatchObject({ inFlight: 1, openWaits: 1 });
    expect(tokens.lastResumeAt).toBeUndefined();
    expect(report.checkedAt - tokens.oldestOpenWaitAt!).toBeGreaterThanOrEqual(0);
    expect(report.checkedAt - tokens.oldestOpenWaitAt!).toBeLessThan(60_000);
    expect(tokens.versions).toEqual([{ version: "v2", runs: 1, drifted: 0 }]);

    const ghosts = byTask.get(`pf-ghost-${uniq}`)!;
    expect(ghosts).toMatchObject({ inFlight: 0, notStarted: 1, pendingVersion: 0 });
    expect(byTask.has("simple")).toBe(false);

    expect(report.totals).toEqual({ inFlight: 4, drifted: 1, notStarted: 2 });

    // The filter a pipeline passes when it knows which tasks a change touched.
    const filtered = await check([sleeperId, "drift-shape"]);
    expect(filtered.tasks.map((t) => t.taskId).sort()).toEqual(["drift-shape", sleeperId].sort());
    expect(filtered.totals.inFlight).toBe(3);
    const none = await check(["nothing-here"]);
    expect(none.tasks).toEqual([]);
    expect(none.totals.inFlight).toBe(0);
  });

  it("counts a run queued on a paused queue, and reports it in flight once it has run and parked for a removed task", async () => {
    // The reviewer's case: a run behind a pause has no run object yet. It
    // still counts, under its task, until the task is gone and it has parked.
    const id = `pf-paused-${uniq}`;
    registry[id] = registry[sleeperId]!;
    await queue("held").pauseQueue();
    await trigger(id, null, { queue: "held" });
    const report = await check([id]);
    expect(report.tasks).toEqual([expect.objectContaining({ taskId: id, inFlight: 0, notStarted: 1 })]);

    // A run that ran, then found its task removed: in flight, pending-version.
    const ran = await trigger(id);
    await waitFor(ran, (s) => s.status === "waiting", "waiting");
    delete registry[id];
    await run(ran).advanceClock(HOUR + 1_000);
    await waitFor(ran, (s) => s.status === "pending-version", "pending-version");
    const after = await check([id]);
    expect(after.tasks[0]).toMatchObject({ taskId: id, inFlight: 1, pendingVersion: 1, notStarted: 1 });
    // A run parked for its task is not waiting on time, so it adds no wait.
    expect(after.tasks[0]!.lastResumeAt).toBeUndefined();
    expect(after.tasks[0]!.openWaits).toBe(0);
  });

  it("lists every shard that ever admitted work, whatever configuration says now", async () => {
    await trigger("simple", { n: 1 }, { queue: "a" });
    await trigger("simple", { n: 1 }, { queue: "b#1" });
    await trigger(`pf-gone-${uniq}`, null, { queue: `pf-gone-${uniq}` });
    expect(await listed()).toEqual(["a", "b#1", `pf-gone-${uniq}`].sort());
  });

  it("reports an item that has not parked since the upgrade under an unknown version, in flight", async () => {
    const runId = await trigger(sleeperId);
    await waitFor(runId, (s) => s.status === "waiting", "waiting");
    // What an item written before v24 looks like: no report from its run.
    await runInDurableObject(queue("pf") as unknown as DurableObjectStub, async (_instance, state) => {
      state.storage.sql.exec(
        `UPDATE queue_item SET code_version = NULL, code_tag = NULL, drifted = NULL, opened = NULL, parked_at = NULL`
      );
    });
    const report = await check([sleeperId]);
    expect(report.tasks[0]).toMatchObject({ inFlight: 1, waiting: 1, notStarted: 0 });
    expect(report.tasks[0]!.versions).toEqual([{ runs: 1, drifted: 0 }]);
  });

  it("reads a shard that never held work without creating it, and merges pages in any order", async () => {
    for (const name of ["x", "y"]) {
      const runId = await trigger(sleeperId, null, { queue: name });
      await waitFor(runId, (s) => s.status === "waiting", "waiting");
    }
    const untouched = "z#7";
    const pages = await Promise.all(
      ["x", "y", untouched].map((key) => preflightQueues(ns(), { env: testEnv, shardKeys: [key] }))
    );
    const created = await runInDurableObject(
      queue(untouched) as unknown as DurableObjectStub,
      async (_instance, state) => state.storage.sql.exec(`SELECT name FROM sqlite_master`).toArray().length
    );
    expect(created).toBe(0);
    expect(pages[2]!.tasks).toEqual([]);
    const forward = mergePreflightReports(pages);
    const backward = mergePreflightReports([...pages].reverse());
    expect(backward.tasks).toEqual(forward.tasks);
    expect(forward.shards).toBe(3);
    // Both reads as one call give the same counts as two pages.
    const whole = await preflightQueues(ns(), { env: testEnv, shardKeys: ["x", "y", untouched] });
    expect(whole.tasks).toEqual(forward.tasks);
  });
});
