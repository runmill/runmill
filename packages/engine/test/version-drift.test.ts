/**
 * Code versions and replay drift on a real run object.
 *
 * A run is never pinned to the code it started with, so these cover what an
 * operator gets instead: which deployed code every pass ran on, and a durable,
 * visible record when a deploy changed a task's shape under a run that was
 * already in flight. A "deploy" here is two things changing between passes:
 * the version metadata the object sees, and the shape `deployedShape` hands
 * the task body.
 */
import { env, runInDurableObject } from "cloudflare:test";
import superjson from "superjson";
import { afterEach, describe, expect, it } from "vitest";
import {
  appsDOName,
  bootstrapMeta,
  DO_MIGRATIONS,
  ENGINE_FORMAT_VERSION,
  ensureFormat,
  parseDuration,
  queryRuns,
  queueDOName,
  runDOName,
  setTestEnvOverride,
  type AlertEvent,
  type AppManifest,
  type RunId,
  type RunSnapshot,
  type RunTrace,
} from "../src/index";
import { alertDeliveries, appControl, appRegistry, deployedShape } from "./fixtures/worker";

declare module "cloudflare:test" {
  interface ProvidedEnv {
    RUNMILL: DurableObjectNamespace;
    RUNMILL_ALERT: DurableObjectNamespace;
    RUNMILL_APPS: DurableObjectNamespace;
  }
}

interface RunStub {
  start(opts: { env: string; runId: RunId; taskId: string; payload: string }): Promise<RunSnapshot>;
  getState(): Promise<RunSnapshot>;
  getTrace(opts?: { logs?: number }): Promise<RunTrace>;
  advanceClock(ms: number): Promise<void>;
}

const HOUR = parseDuration("1h");
let seq = 0;

/** A Worker version as the binding presents it. Mutated in place to "deploy". */
function versionVars(id: string, tag = "") {
  return { CF_VERSION_METADATA: { id, tag, timestamp: "2026-12-01T00:00:00.000Z" } };
}

function freshRun(ns: DurableObjectNamespace, envName: string, taskId = "drift-shape") {
  const runId: RunId = `run_vd-${++seq}`;
  const key = `${envName}:${runId}`;
  deployedShape.set(key, "v1");
  const name = runDOName(envName, runId);
  const stub = () => ns.get(ns.idFromName(name)) as unknown as RunStub;
  return {
    runId,
    key,
    name,
    stub,
    start: () =>
      stub().start({ env: envName, runId, taskId, payload: superjson.stringify({ key }) }),
  };
}

const window = () => ({ since: Date.now() - 2 * HOUR, until: Date.now() + 6 * HOUR });

describe("code versions", () => {
  it("records the Worker version of each pass and reports start, latest, and history", async () => {
    const envName = `ver${++seq}`;
    const vars = versionVars("ver-1", "release-1");
    setTestEnvOverride(envName, vars);
    const run = freshRun(env.RUNMILL, envName);

    const parked = await run.start();
    expect(parked.status).toBe("waiting");
    expect(parked.version).toEqual({
      started: { id: "ver-1", tag: "release-1", source: "worker" },
      latest: { id: "ver-1", tag: "release-1", source: "worker" },
      history: [{ pass: 1, at: expect.any(Number), version: { id: "ver-1", tag: "release-1", source: "worker" } }],
    });

    // A deploy while the run is parked. The task's shape did not change.
    vars.CF_VERSION_METADATA = { id: "ver-2", tag: "", timestamp: "2026-12-02T00:00:00.000Z" };
    await run.stub().advanceClock(HOUR + 1_000);
    const done = await run.stub().getState();
    expect(done.status).toBe("completed");
    expect(done.version?.started).toEqual({ id: "ver-1", tag: "release-1", source: "worker" });
    // An empty tag is no tag.
    expect(done.version?.latest).toEqual({ id: "ver-2", source: "worker" });
    expect(done.version?.history.map((h) => [h.pass, h.version?.id])).toEqual([
      [1, "ver-1"],
      [2, "ver-2"],
    ]);
    // Same shape on new code is not drift.
    expect(done.drift).toBeUndefined();

    // The timeline says which code each span's pass ran on.
    const trace = await run.stub().getTrace();
    const meta = (name: string) => trace.spans.find((s) => s.name === name)?.meta;
    expect(meta("a")?.version).toBe("ver-1");
    expect(meta("b")?.version).toBe("ver-2");
    expect(trace.versions.map((v) => v.version?.id)).toEqual(["ver-1", "ver-2"]);

    // The index row carries the latest pass's version, and it filters.
    const rows = await queryRuns(env.RUNMILL, { env: envName, ...window(), codeVersion: "ver-2" });
    expect(rows.map((r) => r.runId)).toEqual([run.runId]);
    expect(rows[0]?.codeVersion).toBe("ver-2");
    expect(rows[0]?.drifted).toBeUndefined();
    expect(await queryRuns(env.RUNMILL, { env: envName, ...window(), codeVersion: "ver-1" })).toEqual([]);
  });

  it("records no version, and reports none, on a Worker without the binding", async () => {
    const envName = `ver${++seq}`;
    setTestEnvOverride(envName, {});
    const run = freshRun(env.RUNMILL, envName);
    await run.start();
    await run.stub().advanceClock(HOUR + 1_000);
    const done = await run.stub().getState();
    expect(done.status).toBe("completed");
    expect(done.version).toBeUndefined();
    const trace = await run.stub().getTrace();
    expect(trace.spans.some((s) => s.meta?.version !== undefined)).toBe(false);
    const [row] = await queryRuns(env.RUNMILL, { env: envName, ...window() });
    expect(row?.runId).toBe(run.runId);
    expect(row?.codeVersion).toBeUndefined();
  });

  it("keeps the started version honest when the binding arrives mid-run", async () => {
    const envName = `ver${++seq}`;
    const vars: Record<string, unknown> = {};
    setTestEnvOverride(envName, vars);
    const run = freshRun(env.RUNMILL, envName);
    await run.start();
    Object.assign(vars, versionVars("ver-9"));
    await run.stub().advanceClock(HOUR + 1_000);
    const done = await run.stub().getState();
    // The first pass ran on code nobody named, so nothing claims it did.
    expect(done.version?.started).toBeUndefined();
    expect(done.version?.latest?.id).toBe("ver-9");
    expect(done.version?.history.map((h) => [h.pass, h.version?.id])).toEqual([
      [1, undefined],
      [2, "ver-9"],
    ]);
  });
});

describe("replay drift on a run object", () => {
  it("records drift a deploy caused, with the versions either side, and the run proceeds", async () => {
    const envName = `drift${++seq}`;
    const vars = versionVars("ver-1");
    setTestEnvOverride(envName, vars);
    const run = freshRun(env.RUNMILL, envName);
    const healthy = freshRun(env.RUNMILL, envName);
    await run.start();
    await healthy.start();

    // Deploy v2 of the task under the parked run only.
    deployedShape.set(run.key, "v2");
    vars.CF_VERSION_METADATA = { id: "ver-2", tag: "", timestamp: "" };
    await run.stub().advanceClock(HOUR + 1_000);
    const parked = await run.stub().getState();
    // Visibility only: the new code ran, "c" executed, and the run parked again.
    expect(parked.status).toBe("waiting");
    expect(parked.steps.map((s) => s.id)).toContain("c");
    expect(parked.drift).toEqual([
      {
        kind: "reordered",
        stepIds: ["$sleep"],
        count: 1,
        pass: 2,
        lastPass: 2,
        at: expect.any(Number),
        version: { id: "ver-2", source: "worker" },
        previousVersion: { id: "ver-1", source: "worker" },
      },
      {
        kind: "missing",
        stepIds: ["a"],
        count: 1,
        pass: 2,
        lastPass: 2,
        at: expect.any(Number),
        version: { id: "ver-2", source: "worker" },
        previousVersion: { id: "ver-1", source: "worker" },
      },
    ]);

    // The next pass sees the same drift again. It moves `lastPass` and adds nothing.
    await run.stub().advanceClock(HOUR + 1_000);
    const done = await run.stub().getState();
    expect(done.status).toBe("completed");
    expect(superjson.parse(done.output!)).toBe("v2");
    expect(done.drift?.map((d) => [d.kind, d.pass, d.lastPass])).toEqual([
      ["reordered", 2, 3],
      ["missing", 2, 3],
    ]);

    // The runs list can find it without opening it, and leaves the healthy run out.
    const drifted = await queryRuns(env.RUNMILL, { env: envName, ...window(), drifted: true });
    expect(drifted.map((r) => r.runId)).toEqual([run.runId]);
    expect(drifted[0]?.drifted).toBe(true);
    const all = await queryRuns(env.RUNMILL, { env: envName, ...window() });
    expect(all.map((r) => r.runId).sort()).toEqual([run.runId, healthy.runId].sort());
    expect(all.find((r) => r.runId === healthy.runId)?.drifted).toBeUndefined();
  });

  it("reports drift with no deploy between the passes as the same version", async () => {
    const envName = `drift${++seq}`;
    setTestEnvOverride(envName, versionVars("ver-1"));
    const run = freshRun(env.RUNMILL, envName);
    await run.start();
    deployedShape.set(run.key, "v2"); // the shape changed, the version did not
    await run.stub().advanceClock(HOUR + 1_000);
    const snap = await run.stub().getState();
    const missing = snap.drift?.find((d) => d.kind === "missing");
    expect(missing?.version?.id).toBe("ver-1");
    expect(missing?.previousVersion?.id).toBe("ver-1");
  });

  it("emits run.drifted once per new finding", async () => {
    const envName = `drift-alert${++seq}`;
    setTestEnvOverride(envName, versionVars("ver-1"));
    const run = freshRun(env.RUNMILL_ALERT, envName);
    await run.start();
    deployedShape.set(run.key, "v2");
    setTestEnvOverride(envName, versionVars("ver-2"));
    await run.stub().advanceClock(HOUR + 1_000);
    const events = async () =>
      alertDeliveries
        .filter((d) => d.delivery.env === envName)
        .map((d) => d.delivery.event)
        .filter((e): e is Extract<AlertEvent, { type: "run.drifted" }> => e.type === "run.drifted");
    const deadline = Date.now() + 8_000;
    while ((await events()).length < 2 && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 40));
    }
    const seen = await events();
    expect(seen.map((e) => e.kind).sort()).toEqual(["missing", "reordered"]);
    const missing = seen.find((e) => e.kind === "missing")!;
    expect(missing).toMatchObject({
      taskId: "drift-shape",
      runId: run.runId,
      stepIds: ["a"],
      pass: 2,
      version: "ver-2",
      previousVersion: "ver-1",
    });
    // The repeat on the next pass is not a new finding and sends nothing.
    await run.stub().advanceClock(HOUR + 1_000);
    expect((await run.stub().getState()).status).toBe("completed");
    await new Promise((r) => setTimeout(r, 250));
    expect(await events()).toHaveLength(2);
  });
});

describe("app passes", () => {
  afterEach(() => {
    appControl.deploymentId = "dpl_test";
  });

  it("record the app's deployment as the version, and drift from the outcome frame", async () => {
    const envName = `apps-vd${++seq}`;
    const ns = env.RUNMILL_APPS;
    appControl.ns = ns;
    appControl.mode = "normal";
    appControl.residentMs = 0; // park every wait, so each sleep ends a pass
    appControl.deploymentId = "dpl_1";
    // The Worker's own version must not leak into an app pass.
    setTestEnvOverride(envName, versionVars("worker-ver"));
    const manifest: AppManifest = {
      version: 1,
      app: "bots",
      url: "https://bots.test/api/runmill",
      deploymentId: "dpl_1",
      tasks: Object.keys(appRegistry).map((id) => ({
        id,
        kind: "task" as const,
        queue: id,
        hasSchema: false,
      })),
      queues: {},
    };
    await (ns.get(ns.idFromName(appsDOName(envName))) as unknown as {
      registerApp(args: { env: string; manifest: AppManifest }): Promise<unknown>;
    }).registerApp({ env: envName, manifest });

    const key = `${envName}:app`;
    deployedShape.set(key, "v1");
    const { runId } = await (ns.get(ns.idFromName(queueDOName(envName, "app-shape"))) as unknown as {
      enqueue(item: Record<string, unknown>): Promise<{ runId: RunId }>;
    }).enqueue({ env: envName, queue: "app-shape", taskId: "app-shape", payload: superjson.stringify({ key }) });
    const run = () => ns.get(ns.idFromName(runDOName(envName, runId))) as unknown as RunStub;
    const waitFor = async (ok: (s: RunSnapshot) => boolean) => {
      const deadline = Date.now() + 15_000;
      for (;;) {
        try {
          const snap = await run().getState();
          if (ok(snap)) return snap;
        } catch {
          // Not dispatched yet.
        }
        if (Date.now() > deadline) throw new Error("run never got there");
        await new Promise((r) => setTimeout(r, 20));
      }
    };

    const parked = await waitFor((s) => s.status === "waiting" && s.version !== undefined);
    expect(parked.version?.started).toEqual({ id: "dpl_1", source: "app", app: "bots" });
    expect(parked.session?.deploymentId).toBe("dpl_1");

    // The app deploys a new shape.
    appControl.deploymentId = "dpl_2";
    deployedShape.set(key, "v2");
    await run().advanceClock(HOUR + 1_000);
    const after = await waitFor((s) => s.drift !== undefined && s.status === "waiting");
    expect(after.version?.latest).toEqual({ id: "dpl_2", source: "app", app: "bots" });
    expect(after.session?.deploymentId).toBe("dpl_2");
    const missing = after.drift?.find((d) => d.kind === "missing");
    expect(missing).toMatchObject({
      stepIds: ["a"],
      version: { id: "dpl_2", source: "app", app: "bots" },
      previousVersion: { id: "dpl_1", source: "app", app: "bots" },
    });
  });
});

describe("upgrading a run stored at v22", () => {
  it("migrates a parked run, says its early passes are unknown, and carries on", async () => {
    const envName = `upgrade${++seq}`;
    const vars: Record<string, unknown> = {};
    setTestEnvOverride(envName, vars);
    const run = freshRun(env.RUNMILL, envName);
    expect((await run.start()).status).toBe("waiting");

    // Put the object back the way an engine at v22 left it: none of the v23
    // tables or columns, and the format stamp saying so. Then drop the
    // instance, so the next call migrates the way a fresh deploy would.
    await runInDurableObject(run.stub() as unknown as DurableObjectStub, async (_instance, state) => {
      const sql = state.storage.sql;
      sql.exec(`DROP TABLE run_version`);
      sql.exec(`DROP TABLE run_drift`);
      sql.exec(`ALTER TABLE index_run DROP COLUMN drifted`);
      sql.exec(`ALTER TABLE index_run DROP COLUMN code_version`);
      // And none of v24's, which the ladder adds again on the way up.
      sql.exec(`DROP INDEX index_run_live`);
      sql.exec(`ALTER TABLE index_run DROP COLUMN resume_at`);
      sql.exec(`DROP INDEX queue_item_pending_version`);
      sql.exec(`ALTER TABLE queue_item DROP COLUMN pending_version`);
      sql.exec(`DROP TABLE live_index`);
      sql.exec(`UPDATE _rm_meta SET value = '22' WHERE key = 'format_version'`);
    });
    await runInDurableObject(run.stub() as unknown as DurableObjectStub, async (_instance, state) => {
      try {
        state.abort("reset to replay the upgrade");
      } catch {
        // abort() throws by design once it has scheduled the reset.
      }
    }).catch(() => {});

    // The new engine sees the deploy, and the run still completes.
    vars.CF_VERSION_METADATA = { id: "ver-new", tag: "", timestamp: "" };
    let done: RunSnapshot | undefined;
    for (let i = 0; i < 20; i++) {
      try {
        await run.stub().advanceClock(HOUR + 1_000);
        done = await run.stub().getState();
        break;
      } catch {
        // The first call after the reset may land on the dropped instance.
      }
    }
    expect(done?.status).toBe("completed");
    expect(superjson.parse(done!.output!)).toBe("v1");
    // Passes before the upgrade are recorded as unknown from pass 1, so the
    // first known version is not mistaken for the one the run started on.
    expect(done?.version?.started).toBeUndefined();
    expect(done?.version?.latest?.id).toBe("ver-new");
    expect(done?.version?.history.map((h) => [h.pass, h.version?.id])).toEqual([
      [1, undefined],
      [2, "ver-new"],
    ]);
    expect(done?.drift).toBeUndefined();

    const format = await runInDurableObject(
      run.stub() as unknown as DurableObjectStub,
      async (_instance, state) =>
        state.storage.sql.exec(`SELECT value FROM _rm_meta WHERE key = 'format_version'`).one().value
    );
    expect(format).toBe(String(ENGINE_FORMAT_VERSION));
  });

  it("the v23 rung builds what it promises on a v22 object holding a started run", async () => {
    const ns = env.RUNMILL;
    const stub = ns.get(ns.idFromName(`vd-ladder-${++seq}`));
    const rows = await runInDurableObject(stub, async (_instance, state) => {
      const sql = state.storage.sql;
      const meta = bootstrapMeta(sql);
      ensureFormat(meta, sql, DO_MIGRATIONS, 22);
      sql.exec(
        `INSERT INTO run (id, task_id, status, payload, run_attempts, run_format, created_at, updated_at, started_at)
           VALUES ('run_x', 't', 'waiting', 'null', 0, 1, 100, 100, 150)`
      );
      sql.exec(`INSERT INTO _rm_meta (key, value) VALUES ('pass_count', '4')`);
      ensureFormat(meta, sql, DO_MIGRATIONS, 23);
      return sql.exec(`SELECT * FROM run_version`).toArray();
    });
    expect(rows).toEqual([{ pass: 1, version: null, tag: null, source: null, app: null, at: 150 }]);
  });
});
