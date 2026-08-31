/**
 * Empty the bench environment's storage and prove it is empty.
 *
 *   bun packages/runmill/bench/destroy.ts [--since=90d]
 *
 * The Worker stays deployed: this deletes the data it holds, not the Worker
 * itself. Deleting the Worker is `wrangler delete --name runmill-bench`, and
 * it is deliberately not done here, because a script that can delete a
 * deployment is a script that will eventually delete the wrong one.
 *
 * The destroy is confirmed rather than trusted. The route returns a summary of
 * what it removed, and a summary is a claim; the check afterwards is a fresh
 * read of the runs list, the batch directory, the bulk directory, the
 * waitpoint directory, and every queue's depth.
 */
import { errorTally, harness } from "./lib/harness";
import { round, sleep } from "./lib/stats";

const arg = (name: string, fallback: string): string => {
  const hit = process.argv.find((a) => a.startsWith(`--${name}=`));
  return hit === undefined ? fallback : hit.slice(name.length + 3);
};

const SINCE = arg("since", "90d");

const h = harness("destroy");
const { api, log } = h;

async function census(label: string): Promise<Record<string, number>> {
  const [runs, batches, actions, waitpoints, queues] = await Promise.all([
    api.runs(`since=90d&limit=40000`, "census-runs"),
    api.get<{ batches: unknown[] }>("/batches?limit=500", { label: "census-batches", timeoutMs: 60_000 }),
    api.get<{ actions: unknown[] }>("/bulk?limit=500", { label: "census-bulk", timeoutMs: 60_000 }),
    api.waitpoints(2000),
    api.queues(),
  ]);
  const depth = (queues.body?.queues ?? []).reduce((a, q) => a + q.pending + q.executing + q.parked, 0);
  const out = {
    runs: runs.body?.runs.length ?? -1,
    batches: batches.body?.batches.length ?? -1,
    bulkActions: actions.body?.actions.length ?? -1,
    waitpoints: waitpoints.body?.waitpoints.length ?? -1,
    queueDepth: depth,
  };
  log(`${label}: ${JSON.stringify(out)}`);
  return out;
}

async function main(): Promise<void> {
  log(`origin ${h.origin}`);

  const env = await api.get<{ name: string; isProduction: boolean }>("/environment", { label: "env" });
  if (!env.ok || env.body === undefined) throw new Error(`cannot read environment: ${env.kind}`);
  const name = env.body.name;
  log(`environment "${name}" (isProduction=${env.body.isProduction})`);

  const before = await census("before");

  log(`destroying "${name}" with since=${SINCE}`);
  const startedAt = Date.now();
  const res = await api.destroy(name, SINCE);
  const ms = Date.now() - startedAt;
  if (!res.ok || res.body === undefined) {
    log(`destroy failed after ${round(ms)}ms: ${res.kind}`);
    h.save("results.json", { before, failed: res.kind, ms, errors: errorTally(api) });
    process.exit(1);
  }
  log(`destroy returned in ${round(ms)}ms: ${JSON.stringify(res.body.summary)}`);

  // Directory rows and index buckets settle a moment after the sweep returns.
  await sleep(5000);
  const after = await census("after");

  const leftovers = Object.entries(after).filter(([, v]) => v > 0);
  const results = {
    environment: name,
    since: SINCE,
    destroyMs: ms,
    summary: res.body.summary,
    before,
    after,
    emptied: leftovers.length === 0,
    leftovers: Object.fromEntries(leftovers),
    errors: errorTally(api),
  };
  h.save("results.json", results);

  const report = [
    "## Environment destroy",
    "",
    `Environment: ${name}`,
    `Destroy call: ${round(ms)}ms`,
    `Summary: ${JSON.stringify(res.body.summary)}`,
    `Before: ${JSON.stringify(before)}`,
    `After: ${JSON.stringify(after)}`,
    "",
    leftovers.length === 0
      ? "Storage is empty."
      : `Still present: ${leftovers.map(([k, v]) => `${k}=${v}`).join(", ")}`,
  ].join("\n");

  console.log(`\n${report}\n`);
  await Bun.write(`${h.out}/report.md`, report);
}

await main();
