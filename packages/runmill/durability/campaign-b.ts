/**
 * Campaign B: upgrade mid-flight.
 *
 * Build live, half-finished state with the engine from the initial checkpoint
 * (storage format v17, before the duty list and before per-member batch create
 * attempts), kill it, then bring up HEAD (v18) against the very same state
 * directory and ask whether the in-flight work survives the upgrade.
 *
 * The campaign is void unless both builds address the same objects, so that is
 * checked first and checked from disk. `wrangler dev --persist-to DIR` stores
 * Durable Objects at DIR/v3/do/<worker-name>-<class-name>/<id>.sqlite, so two
 * builds share objects exactly when they agree on the Worker name and the
 * class name. Both configs say `runmill-durability` and `Runmill`. If the run
 * ends up with two namespace directories, or if HEAD cannot read a run the old
 * engine created, the result is reported as void rather than dressed up.
 *
 * The fixture app is copied into the old worktree verbatim. That is safe
 * because the SDK surface did not move between the checkpoint and HEAD: the
 * diff over packages/runmill/src between the two commits touches only
 * src/test/index.ts, which the fixture does not import. Only the engine
 * changed, which is the point.
 *
 *   bun packages/runmill/durability/campaign-b.ts
 */
import { cpSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { Api } from "./lib/api";
import { driveRecovery, formatSweep, sweep, waitForConvergence } from "./lib/invariants";
import { DriverModel } from "./lib/model";
import { killAndWait, startDev, type DevServer } from "./lib/proc";
import { snapshotState, versionDiff, type StateSnapshot } from "./lib/state";
import { tokenOf, trigger } from "./lib/workload";

const NEW_REPO = "/home/mendy/runmill";
const OLD_REPO = "/tmp/runmill-old";
const NEW_APP = `${NEW_REPO}/packages/runmill/durability/app`;
const OLD_APP = `${OLD_REPO}/packages/runmill/durability/app`;
const NEW_WRANGLER = `${NEW_REPO}/node_modules/.bin/wrangler`;
const OLD_WRANGLER = `${OLD_REPO}/node_modules/.bin/wrangler`;

const OUT = "/tmp/runmill-dur/campaign-b";
const STATE = `${OUT}/state`;
const PORT = 8840;

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const logLines: string[] = [];
const log = (msg: string) => {
  const line = `[${new Date().toISOString()}] ${msg}`;
  console.log(line);
  logLines.push(line);
};

const findings: Array<{ id: string; verdict: string; detail?: unknown }> = [];
const record = (id: string, verdict: string, detail?: unknown) => {
  findings.push({ id, verdict, detail });
  log(`FINDING ${id}: ${verdict}`);
};

/** Tail of a wrangler log, for capturing what the engine printed verbatim. */
function logTail(path: string, lines = 60): string {
  try {
    const all = readFileSync(path, "utf8").split("\n");
    return all.slice(-lines).join("\n");
  } catch {
    return "(log unreadable)";
  }
}

function versionSummary(snap: StateSnapshot): string {
  return `namespaces=${JSON.stringify(snap.namespaces)} objects=${snap.objects.length} byVersion=${JSON.stringify(snap.byVersion)} byRole=${JSON.stringify(snap.byRole)}`;
}

async function main(): Promise<void> {
  rmSync(OUT, { recursive: true, force: true });
  mkdirSync(STATE, { recursive: true });

  // The fixture app, verbatim, in the old worktree.
  mkdirSync(`${OLD_REPO}/packages/runmill/durability`, { recursive: true });
  rmSync(OLD_APP, { recursive: true, force: true });
  cpSync(NEW_APP, OLD_APP, { recursive: true });
  log(`copied fixture app into the old worktree at ${OLD_APP}`);

  const api = new Api(PORT);
  const model = new DriverModel();

  // ------------------------------------------------------------------
  // Phase 1: the OLD engine builds mid-flight state.
  // ------------------------------------------------------------------
  log(`=== phase 1: OLD engine (checkpoint 152392c9, storage v17) ===`);
  let server: DevServer = await startDev({
    cwd: OLD_APP,
    wrangler: OLD_WRANGLER,
    port: PORT,
    inspectorPort: PORT + 1000,
    persistTo: STATE,
    logPath: `${OUT}/old-1.log`,
  });
  log(`old engine up pid=${server.pid} boot=${server.bootId}`);

  model.at(1, "old-seed");

  // Terminal runs with idempotency keys, written by the old engine.
  const oldKeys: string[] = [];
  for (let i = 0; i < 20; i++) {
    const key = `old-key-${i}`;
    oldKeys.push(key);
    await trigger(api, model, "dur-quick", { n: i }, { idempotencyKey: key, tags: ["old"] });
  }
  for (let i = 0; i < 5; i++) await trigger(api, model, "dur-doomed", undefined);

  // Runs parked on tokens. Two get completed by the NEW engine, two stay open.
  const tokenRuns: string[] = [];
  for (let i = 0; i < 4; i++) {
    const runId = await trigger(
      api,
      model,
      "dur-token-wait",
      { label: `old-${i}` },
      { expect: i < 2 ? "wait-closed" : "wait-open" }
    );
    if (runId) tokenRuns.push(runId);
  }

  // Runs parked on timers, to see whether a v17 sleep memo still reads under v18.
  for (let i = 0; i < 3; i++) {
    await trigger(api, model, "dur-sleep", { duration: "45s", n: i }, { expect: "wait-timer" });
  }

  // Backlog behind a paused queue.
  await api.pauseQueue("dur-parked");
  model.pausedQueues.add("dur-parked");
  for (let i = 0; i < 10; i++) {
    await trigger(api, model, "dur-parked", { n: i }, { expect: "queued-paused", queue: "dur-parked" });
  }

  // An in-flight batchTriggerAndWait: children slow enough to still be
  // settling when the process dies, so only the batch's own notify can wake
  // the parent, and it must do so under HEAD's wake-once path.
  const parentRunId = await trigger(api, model, "dur-batch-parent", {
    size: 50,
    group: "upgrade",
    childDelayMs: 2500,
  });
  log(`batchTriggerAndWait parent (old engine): ${parentRunId}`);

  // A large fire-and-forget batch, fired without awaiting so the kill can land
  // inside the append-and-seal loop.
  let ffBatchId: string | undefined;
  const ffPromise = api
    .batchTrigger(
      "dur-child",
      Array.from({ length: 900 }, (_, i) => ({ i, group: "upgrade-ff" })),
      60_000
    )
    .then((res) => {
      if (res.ok) {
        ffBatchId = res.body.batchId;
        model.addBatch(res.body.batchId, {
          origin: "confirmed",
          total: res.body.total,
          kind: "fire-and-forget",
        });
      } else {
        model.addLost("old batch-trigger 900", res.error);
      }
    });

  await sleep(7000); // Parents parked, children settling, big batch mid-create.

  // Register the parent's real batch id, read off the run rather than guessed,
  // so the sweep checks the batch that exists instead of one that never did.
  if (parentRunId) {
    const parentSnap = await api.run(parentRunId);
    const parentBatchId = parentSnap.ok ? parentSnap.body.run.batchId : undefined;
    if (parentBatchId) {
      model.addBatch(parentBatchId, {
        origin: "confirmed",
        total: 50,
        kind: "parent-wait",
        parentRunId,
      });
      log(`parent ${parentRunId} is waiting on batch ${parentBatchId}`);
    } else {
      log(`parent ${parentRunId} reports no batchId yet`);
    }
  }

  const preKill = snapshotState(STATE);
  log(`old-engine state before kill: ${versionSummary(preKill)}`);
  const v17Count = preKill.objects.filter((o) => o.formatVersion === 17).length;
  const otherVersions = preKill.objects.filter(
    (o) => o.formatVersion !== undefined && o.formatVersion !== 17
  );
  if (otherVersions.length > 0) {
    record(
      "old-engine-wrote-non-v17",
      `the old engine wrote ${otherVersions.length} objects at a version other than 17`,
      otherVersions.map((o) => ({ role: o.role, key: o.key, v: o.formatVersion }))
    );
  } else {
    record("old-engine-baseline", `all ${v17Count} engine objects are at storage v17 before the upgrade`);
  }

  // Which runs and statuses existed before the upgrade, from the old engine.
  const beforeIndex = await api.runs("limit=5000&since=24h");
  const preUpgradeRuns = beforeIndex.ok ? beforeIndex.body.runs : [];
  log(`old engine index holds ${preUpgradeRuns.length} runs before the kill`);
  const parentBefore = parentRunId ? await api.run(parentRunId) : undefined;
  log(
    `parent status before kill: ${parentBefore?.ok ? parentBefore.body.run.status : "unreadable"}`
  );

  log(`SIGKILL old engine pid=${server.pid}`);
  await killAndWait(server);
  await ffPromise.catch(() => undefined);
  log(`fire-and-forget batch id from the old engine: ${ffBatchId ?? "(request never returned)"}`);

  const afterKill = snapshotState(STATE);
  log(`state after kill, before the new engine starts: ${versionSummary(afterKill)}`);

  // ------------------------------------------------------------------
  // Phase 2: HEAD takes over the same state directory.
  // ------------------------------------------------------------------
  log(`=== phase 2: NEW engine (HEAD, storage v18) on the same state ===`);
  server = await startDev(
    {
      cwd: NEW_APP,
      wrangler: NEW_WRANGLER,
      port: PORT,
      inspectorPort: PORT + 1000,
      persistTo: STATE,
      logPath: `${OUT}/new-1.log`,
    },
    server.bootId
  );
  log(`new engine up pid=${server.pid} boot=${server.bootId}`);

  // Namespace identity. This decides whether the campaign means anything.
  const atBoot = snapshotState(STATE);
  if (atBoot.namespaces.length !== 1 || afterKill.namespaces.length !== 1) {
    record(
      "namespace-mismatch-CAMPAIGN-VOID",
      `the two builds did not share one namespace directory: old=${JSON.stringify(afterKill.namespaces)} new=${JSON.stringify(atBoot.namespaces)}`
    );
  } else if (atBoot.namespaces[0] !== afterKill.namespaces[0]) {
    record(
      "namespace-mismatch-CAMPAIGN-VOID",
      `namespace directory changed from "${afterKill.namespaces[0]}" to "${atBoot.namespaces[0]}"`
    );
  } else {
    record(
      "namespace-shared",
      `both builds address the single namespace directory "${atBoot.namespaces[0]}", holding ${afterKill.objects.length} objects the old engine wrote; the new engine created no second directory`
    );
  }

  // Objects the new engine has not touched yet must still be on v17.
  const untouched = atBoot.objects.filter((o) => o.formatVersion === 17).length;
  log(`at new-engine boot, ${untouched} objects are still at v17 (nothing has touched them)`);

  // A run the OLD engine created, read through the NEW engine. This is the
  // proof that the two builds really are opening the same databases.
  const sampleRun = preUpgradeRuns[0]?.runId;
  if (sampleRun) {
    const read = await api.run(sampleRun);
    if (read.ok) {
      record(
        "old-run-readable-by-new",
        `HEAD read run ${sampleRun}, created by the checkpoint engine, and reports status "${read.body.run.status}"`
      );
    } else {
      record(
        "old-run-unreadable-by-new-CAMPAIGN-VOID",
        `HEAD could not read run ${sampleRun} created by the old engine: ${read.error}`
      );
    }
  }

  // Now touch everything and watch the ladder run.
  log(`applying recovery levers and touching every object`);
  await driveRecovery(api, model, log);
  const allRuns = await api.runs("limit=5000&since=24h");
  if (allRuns.ok) {
    for (const row of allRuns.body.runs) await api.run(row.runId);
  }
  for (const b of model.batches.values()) await api.batch(b.batchId);
  await api.queues();
  await api.waitpoints();

  const afterTouch = snapshotState(STATE);
  log(`state after touching everything: ${versionSummary(afterTouch)}`);
  const migrated = versionDiff(afterKill, afterTouch).filter((d) => d.from === 17 && d.to === 18);
  const stillOld = afterTouch.objects.filter((o) => o.formatVersion === 17);
  record(
    "lazy-migration",
    `${migrated.length} objects migrated v17 to v18 on first touch; ${stillOld.length} objects remain at v17 because nothing has touched them yet`,
    {
      sample: migrated.slice(0, 10).map((m) => ({ role: m.role, key: m.key, from: m.from, to: m.to })),
      untouchedRoles: [...new Set(stillOld.map((o) => o.role ?? "unknown"))],
    }
  );
  const brokenLadder = afterTouch.objects.filter(
    (o) => o.formatVersion !== undefined && o.formatVersion !== 17 && o.formatVersion !== 18
  );
  if (brokenLadder.length > 0) {
    record(
      "ladder-produced-unexpected-version",
      `${brokenLadder.length} objects sit at a version that is neither 17 nor 18`,
      brokenLadder.map((o) => ({ role: o.role, key: o.key, v: o.formatVersion }))
    );
  }

  // Parked runs must still wake when their token completes, even though the
  // waitpoint was minted by the old engine.
  log(`completing tokens minted by the old engine`);
  let woke = 0;
  let refusedToken = 0;
  for (const record0 of model.runs.values()) {
    if (record0.expect !== "wait-closed") continue;
    const token = await tokenOf(api, record0.runId);
    if (token === undefined) {
      refusedToken += 1;
      continue;
    }
    const done = await api.completeToken(token, { approved: true });
    if (done.ok && done.body.completed) {
      record0.tokenId = token;
      model.completedTokens.add(token);
      woke += 1;
    } else {
      refusedToken += 1;
    }
  }
  record(
    "legacy-token-completion",
    `${woke} of ${woke + refusedToken} tokens minted by the old engine were accepted by HEAD`
  );

  // Give the upgraded engine room to settle, nudging as campaign A does.
  let convergence = await waitForConvergence(api, model, { timeoutMs: 150_000 });
  if (!convergence.converged) {
    await driveRecovery(api, model, log);
    convergence = await waitForConvergence(api, model, { timeoutMs: 120_000 });
  }
  log(`convergence under HEAD: ${convergence.converged ? "reached" : "TIMED OUT"} in ${convergence.elapsedMs}ms`);
  if (!convergence.converged) {
    log(`outstanding: ${JSON.stringify(convergence.outstanding).slice(0, 1500)}`);
  }

  // The headline behaviour: a batch created by the old engine settling and
  // waking its parent under HEAD's wake-once path.
  if (parentRunId) {
    const parent = await api.run(parentRunId);
    if (parent.ok) {
      const status = parent.body.run.status;
      const output = parent.body.run.output;
      record(
        "legacy-batch-parent-wake",
        `the batchTriggerAndWait parent created by the old engine ended in "${status}" under HEAD`,
        { runId: parentRunId, output }
      );
    } else {
      record("legacy-batch-parent-unreadable", `parent ${parentRunId} unreadable: ${parent.error}`);
    }
  }

  if (ffBatchId) {
    const detail = await api.batch(ffBatchId);
    if (detail.ok) {
      const p = detail.body.progress;
      record(
        "legacy-fire-and-forget-batch",
        p
          ? `batch created by the old engine: sealed=${p.sealed} appended=${p.appended} total=${p.total} created=${p.created} settled=${p.settled} done=${p.done} notified=${p.notified}`
          : `batch has no live progress (source "${detail.body.source}")`,
        { batchId: ffBatchId, progress: p }
      );
    }
  }

  // The paused queue must still be paused, with its backlog intact.
  const queues = await api.queues();
  if (queues.ok) {
    const q = queues.body.queues.find((x) => x.name === "dur-parked");
    record(
      "paused-queue-across-upgrade",
      q
        ? `queue dur-parked under HEAD: paused=${q.paused} pending=${q.pending} executing=${q.executing}`
        : "queue dur-parked not listed under HEAD",
      q
    );
  }

  // Idempotency keys written by the old engine must still deduplicate.
  let deduped = 0;
  let fresh = 0;
  const freshDetail: string[] = [];
  for (const key of oldKeys) {
    const ids = model.idempotency.get(key);
    if (!ids || ids.size !== 1) continue;
    const original = [...ids][0]!;
    const before = await api.run(original);
    if (!before.ok || before.body.run.status !== "completed") continue;
    const res = await api.trigger("dur-quick", { n: -1 }, { idempotencyKey: key });
    if (!res.ok) continue;
    if (res.body.runId === original && res.body.deduplicated) {
      deduped += 1;
    } else {
      fresh += 1;
      freshDetail.push(`${key}: ${original} -> ${res.body.runId}`);
      model.addIdempotency(key, res.body.runId);
      model.addRun(res.body.runId, "dur-quick", "terminal", { idempotencyKey: key });
    }
  }
  record(
    "legacy-idempotency-dedupe",
    `${deduped} of ${deduped + fresh} idempotency keys written by the old engine still deduplicate under HEAD`,
    fresh > 0 ? { newRuns: freshDetail } : undefined
  );

  // Schedules.
  const schedules = await api.schedules();
  const ticksBefore = await api.runs("limit=5000&since=24h&task=dur-tick");
  await sleep(20_000);
  const ticksAfter = await api.runs("limit=5000&since=24h&task=dur-tick");
  record(
    "schedule-across-upgrade",
    `schedules under HEAD: ${schedules.ok ? JSON.stringify(schedules.body.schedules) : schedules.error}; dur-tick runs ${
      ticksBefore.ok ? ticksBefore.body.runs.length : "?"
    } -> ${ticksAfter.ok ? ticksAfter.body.runs.length : "?"}`
  );

  const report = await sweep(api, model);
  log(`--- invariant sweep under HEAD ---`);
  log(formatSweep(report));

  // ------------------------------------------------------------------
  // Phase 3: refuse-if-newer. Put the OLD engine back on v18 storage.
  // ------------------------------------------------------------------
  log(`=== phase 3: refuse-if-newer, OLD engine on v18 storage ===`);
  const beforeDowngrade = snapshotState(STATE);
  const v18Objects = beforeDowngrade.objects.filter((o) => o.formatVersion === 18);
  log(`${v18Objects.length} objects are now at v18`);

  // Pick a run object that HEAD migrated, so the old engine is asked to open
  // storage from the future rather than storage it wrote itself.
  const v18Run = v18Objects.find((o) => o.role === "run" && o.key !== undefined);
  log(`downgrade probe target: role=${v18Run?.role} key=${v18Run?.key} v=${v18Run?.formatVersion}`);

  await killAndWait(server);

  server = await startDev(
    {
      cwd: OLD_APP,
      wrangler: OLD_WRANGLER,
      port: PORT,
      inspectorPort: PORT + 1000,
      persistTo: STATE,
      logPath: `${OUT}/old-2.log`,
    },
    server.bootId
  );
  log(`old engine back up pid=${server.pid} on storage the new engine migrated`);

  const probes: Array<{ what: string; status?: number; body: string }> = [];

  if (v18Run?.key) {
    const res = await api.call<unknown>("GET", `/runs/${v18Run.key}`);
    probes.push({
      what: `GET /api/runs/${v18Run.key} (object at v18)`,
      status: res.ok ? res.status : res.status,
      body: JSON.stringify(res.ok ? res.body : (res.body ?? res.error)).slice(0, 600),
    });
  }

  // A trigger reaches a queue shard, which HEAD also migrated.
  const trig = await api.trigger("dur-quick", { n: 999 }, { idempotencyKey: "downgrade-probe" });
  probes.push({
    what: `POST /api/tasks/dur-quick/trigger (queue shard at v18)`,
    status: trig.ok ? trig.status : trig.status,
    body: JSON.stringify(trig.ok ? trig.body : (trig.body ?? trig.error)).slice(0, 600),
  });

  const q = await api.queues();
  probes.push({
    what: `GET /api/queues`,
    status: q.ok ? q.status : q.status,
    body: JSON.stringify(q.ok ? q.body : (q.body ?? q.error)).slice(0, 600),
  });

  const listed = await api.runs("limit=100&since=24h");
  probes.push({
    what: `GET /api/runs`,
    status: listed.ok ? listed.status : listed.status,
    body: JSON.stringify(listed.ok ? { count: listed.body.runs.length } : (listed.body ?? listed.error)).slice(0, 600),
  });

  for (const p of probes) log(`downgrade probe: ${p.what} -> status=${p.status} body=${p.body}`);

  const oldLog = logTail(`${OUT}/old-2.log`, 80);
  const refusalLines = oldLog
    .split("\n")
    .filter((l) => /storage format|Refusing|only understands|EngineError/i.test(l))
    .slice(0, 10);
  record(
    "refuse-if-newer",
    refusalLines.length > 0
      ? `the old engine refused v18 storage; it printed: ${refusalLines.join(" || ").slice(0, 900)}`
      : `the old engine printed no recognisable refusal in its log`,
    { probes, refusalLines }
  );

  // The refusal must not have changed anything on disk.
  const afterDowngrade = snapshotState(STATE);
  const corrupted = versionDiff(beforeDowngrade, afterDowngrade);
  record(
    "refusal-left-storage-intact",
    corrupted.length === 0
      ? `no object changed format version while the old engine refused them (${afterDowngrade.objects.filter((o) => o.formatVersion === 18).length} still at v18)`
      : `${corrupted.length} objects changed version during the downgrade attempt`,
    corrupted.slice(0, 10)
  );

  await killAndWait(server).catch(() => undefined);

  writeFileSync(
    `${OUT}/results.json`,
    JSON.stringify(
      {
        findings,
        sweep: {
          hard: report.hard,
          platform: report.platformCounts,
          soft: report.softCounts,
          stats: report.stats,
        },
        convergedUnderHead: convergence.converged,
        convergenceMs: convergence.elapsedMs,
        versions: {
          beforeUpgrade: afterKill.byVersion,
          afterTouch: afterTouch.byVersion,
          afterDowngradeAttempt: afterDowngrade.byVersion,
        },
        migrated: migrated.slice(0, 50),
        probes,
        model: model.summary(),
      },
      null,
      2
    )
  );
  writeFileSync(`${OUT}/driver.log`, logLines.join("\n"));
  log(`done; hard violations under HEAD: ${report.hard.length}`);
}

main().catch((err) => {
  console.error("campaign B crashed:", err);
  writeFileSync(`${OUT}/driver.log`, logLines.join("\n") + `\nCRASH: ${String(err)}`);
  process.exit(2);
});
