/**
 * The pre-deploy check and the live-run directory behind it.
 *
 * The engine class here has two-second index buckets, so a bucket closes and
 * leaves the directory while a test watches, and a ten-second one-time sweep
 * for index objects written before the directory existed.
 */
import { env, runInDurableObject } from "cloudflare:test";
import superjson from "superjson";
import { beforeEach, describe, expect, it } from "vitest";
import {
  indexDOName,
  liveDirDOName,
  newRunId,
  preflightRuns,
  queueDOName,
  runDOName,
  setTestEnvOverride,
  type IndexRow,
  type LiveDirectoryState,
  type PreflightReport,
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
  }): Promise<{ runId: RunId }>;
}

interface LiveDirStub {
  liveIndexTargets(args: { env: string }): Promise<LiveDirectoryState>;
}

interface IndexStub {
  upsertIndexRun(args: { env: string; key: string; row: IndexRow }): Promise<void>;
}

const BUCKET_MS = 2_000;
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
const directory = () => stub<LiveDirStub>(liveDirDOName(testEnv));

/** "Deploy" a Worker version: every pass after this reads it. */
const version = (id: string) => {
  vars.CF_VERSION_METADATA = { id, tag: "", timestamp: "" };
};

async function trigger(taskId: string, payload: unknown = null, runId?: RunId): Promise<RunId> {
  const queue = "pf";
  const res = await stub<QueueStub>(queueDOName(testEnv, queue)).enqueue({
    env: testEnv,
    queue,
    taskId,
    payload: superjson.stringify(payload),
    runId,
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

async function until<T>(read: () => Promise<T>, ok: (v: T) => boolean, what: string, timeoutMs = 15_000) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const v = await read();
    if (ok(v)) return v;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}: ${JSON.stringify(v)}`);
    await new Promise((r) => setTimeout(r, 50));
  }
}

/** Check until the one-time sweep has finished, so the counts are whole. */
const check = (taskIds?: string[]): Promise<PreflightReport> =>
  until(() => preflightRuns(ns(), { env: testEnv, taskIds }), (r) => r.coverage.complete, "a complete check");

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
  it("groups runs in flight by task and version, counts drift, and leaves out what has nothing recorded", async () => {
    version("v1");
    const sleepers = [await trigger(sleeperId), await trigger(sleeperId)];
    for (const id of sleepers) await waitFor(id, (s) => s.status === "waiting", "waiting");

    // A run whose task changed shape under it: it drifts on its second pass
    // and parks again, still in flight.
    const driftRun = newRunId();
    const key = `${testEnv}:${driftRun}`;
    deployedShape.set(key, "v1");
    await trigger("drift-shape", { key }, driftRun);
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

    // Settled runs are not in flight at all.
    const finished = await trigger("simple", { n: 1 });
    await waitFor(finished, (s) => s.status === "completed", "completed");

    const report = await check();
    const byTask = new Map(report.tasks.map((t) => [t.taskId, t]));

    const sleeping = byTask.get(sleeperId)!;
    expect(sleeping.inFlight).toBe(2);
    expect(sleeping.waiting).toBe(2);
    expect(sleeping.drifted).toBe(0);
    expect(sleeping.versions).toEqual([{ version: "v1", runs: 2, drifted: 0 }]);
    expect(sleeping.openWaits).toBe(0);
    // An hour out, give or take the time the test took.
    expect(sleeping.lastResumeAt! - report.checkedAt).toBeGreaterThan(HOUR - 60_000);
    expect(sleeping.lastResumeAt! - report.checkedAt).toBeLessThanOrEqual(HOUR);

    const drifted = byTask.get("drift-shape")!;
    expect(drifted.inFlight).toBe(1);
    expect(drifted.drifted).toBe(1);
    expect(drifted.versions).toEqual([{ version: "v2", runs: 1, drifted: 1 }]);

    const tokens = byTask.get(tokenId)!;
    expect(tokens.inFlight).toBe(1);
    expect(tokens.openWaits).toBe(1);
    expect(tokens.lastResumeAt).toBeUndefined();
    expect(tokens.versions).toEqual([{ version: "v2", runs: 1, drifted: 0 }]);

    const ghosts = byTask.get(`pf-ghost-${uniq}`)!;
    expect(ghosts.inFlight).toBe(0);
    expect(ghosts.notStarted).toBe(1);
    expect(byTask.has("simple")).toBe(false);

    expect(report.totals).toEqual({ inFlight: 4, drifted: 1, notStarted: 1 });
    // One read per index object that holds a live run, and the directory says
    // which those are.
    const listed = await directory().liveIndexTargets({ env: testEnv });
    expect(report.objects).toBeGreaterThanOrEqual(1);
    expect(report.objects).toBeLessThanOrEqual(listed.targets.length + 4);

    // The filter a pipeline passes when it knows which tasks a change touched.
    const filtered = await preflightRuns(ns(), { env: testEnv, taskIds: [sleeperId, "drift-shape"] });
    expect(filtered.tasks.map((t) => t.taskId).sort()).toEqual(["drift-shape", sleeperId].sort());
    expect(filtered.totals.inFlight).toBe(3);
    const none = await preflightRuns(ns(), { env: testEnv, taskIds: ["nothing-here"] });
    expect(none.tasks).toEqual([]);
    expect(none.totals.inFlight).toBe(0);
  });

  it("reports a pending-version run that ran before as in flight", async () => {
    const id = `pf-gone-${uniq}`;
    registry[id] = registry[sleeperId]!;
    const runId = await trigger(id);
    await waitFor(runId, (s) => s.status === "waiting", "waiting");
    delete registry[id];
    await run(runId).advanceClock(HOUR + 1_000);
    await waitFor(runId, (s) => s.status === "pending-version", "pending-version");
    const report = await check([id]);
    expect(report.tasks).toHaveLength(1);
    expect(report.tasks[0]).toMatchObject({ taskId: id, inFlight: 1, pendingVersion: 1, notStarted: 0 });
    // A run parked for its task is not waiting on time, so it adds no wait.
    expect(report.tasks[0]!.lastResumeAt).toBeUndefined();
  });
});

describe("the live-run directory", () => {
  it("drops a bucket once it closes with nothing live, and keeps one that still holds a parked run", async () => {
    const done = await trigger("simple", { n: 2 });
    await waitFor(done, (s) => s.status === "completed", "completed");
    const parked = await trigger(sleeperId);
    await waitFor(parked, (s) => s.status === "waiting", "waiting");
    // Every bucket but the parked run's closes empty and leaves on its own
    // alarm; the parked run's bucket stays listed past its close.
    const left = await until(
      () => directory().liveIndexTargets({ env: testEnv }),
      (d) => d.targets.length === 1 && Date.now() > (d.targets[0]!.bucket + 3) * BUCKET_MS,
      "only the parked run's bucket, closed",
      20_000
    );
    // Read where the row lives only now: a write that lands after the run
    // reports waiting can still move it to the next bucket, which on a loaded
    // machine is often only a moment away with buckets this narrow.
    const parkedBucket = await runInDurableObject(
      run(parked) as unknown as DurableObjectStub,
      async (_instance, state) =>
        String(
          state.storage.sql.exec(`SELECT value FROM _rm_meta WHERE key = 'index_at'`).one().value
        )
    );
    expect(indexDOName(testEnv, left.targets[0]!.bucket, left.targets[0]!.shard)).toBe(parkedBucket);
    const report = await check([sleeperId]);
    expect(report.totals.inFlight).toBe(1);
    expect(report.objects).toBe(1);

    // When the run moves on, its old bucket loses its last live row and
    // leaves at once, because it is already closed.
    await run(parked).advanceClock(HOUR + 1_000);
    await waitFor(parked, (s) => s.status === "completed", "completed");
    const after = await directory().liveIndexTargets({ env: testEnv });
    expect(after.targets.map((t) => indexDOName(testEnv, t.bucket, t.shard))).not.toContain(parkedBucket);
  });

  it("finds runs indexed before it existed with a one-time sweep", async () => {
    // An index object written by an engine with no directory: a live row,
    // and no record of ever having listed itself.
    const bucket = Math.floor(Date.now() / BUCKET_MS) - 2;
    const name = indexDOName(testEnv, bucket, 0);
    const index = stub<IndexStub>(name);
    const runId = newRunId();
    const row: IndexRow = {
      runId,
      taskId: "pf-legacy",
      status: "completed",
      createdAt: Date.now() - 5_000,
      updatedAt: bucket * BUCKET_MS,
      startedAt: Date.now() - 5_000,
    };
    await index.upsertIndexRun({ env: testEnv, key: `${bucket}:0`, row });
    await runInDurableObject(index as unknown as DurableObjectStub, async (_instance, state) => {
      state.storage.sql.exec(`UPDATE index_run SET status = 'waiting', finished_at = NULL`);
      state.storage.sql.exec(`DELETE FROM _rm_meta WHERE key = 'live_listed'`);
    });

    const first = await preflightRuns(ns(), { env: testEnv });
    const report = first.coverage.complete ? first : await check();
    expect(report.coverage.since).toBeLessThanOrEqual(Date.now() - 10_000 + BUCKET_MS);
    expect(report.tasks.find((t) => t.taskId === "pf-legacy")).toMatchObject({ inFlight: 1, waiting: 1 });

    // The sweep asked buckets that never held a run without creating them.
    const empty = stub<IndexStub>(indexDOName(testEnv, bucket - 1, 1));
    const created = await runInDurableObject(empty as unknown as DurableObjectStub, async (_instance, state) =>
      state.storage.sql.exec(`SELECT name FROM sqlite_master WHERE name = '_rm_meta'`).toArray().length
    );
    expect(created).toBe(0);
  });
});
