/**
 * Submit many HTTP triggers to a running Worker, wait for every run to
 * complete, then report request throughput and run latency percentiles.
 *
 *   bun run dev            # in one terminal
 *   bun bench.ts [count]   # in another (default 200)
 *
 * Local Wrangler results describe the development server. They do not predict
 * production throughput.
 */
const BASE = process.env.RUNMILL_URL ?? "http://localhost:8787/admin/runmill";
const COUNT = Number(process.argv[2] ?? 200);
const CONCURRENCY = 20; // parallel trigger connections

interface Row {
  runId: string;
  status: string;
  createdAt: number;
  updatedAt: number;
}

async function trigger(i: number): Promise<string> {
  const res = await fetch(`${BASE}/api/tasks/send-receipt/trigger`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ payload: { orderId: `bench-${i}`, to: "bench@example.com" } }),
  });
  if (!res.ok) throw new Error(`trigger ${i} failed: ${res.status}`);
  return ((await res.json()) as { runId: string }).runId;
}

const startedAt = Date.now();
const ids = new Set<string>();
let next = 0;
await Promise.all(
  Array.from({ length: CONCURRENCY }, async () => {
    for (;;) {
      const i = next++;
      if (i >= COUNT) return;
      ids.add(await trigger(i));
    }
  })
);
const triggeredAt = Date.now();
console.log(
  `${COUNT} triggers in ${triggeredAt - startedAt}ms (${((COUNT * 1000) / (triggeredAt - startedAt)).toFixed(0)}/s accepted)`
);

// Poll the runs API until every benchmark run reports completed.
let rows: Row[] = [];
for (;;) {
  const res = await fetch(`${BASE}/api/runs?task=send-receipt&since=15m&limit=1000`);
  const body = (await res.json()) as { runs: Row[] };
  rows = body.runs.filter((r) => ids.has(r.runId));
  const done = rows.filter((r) => r.status === "completed").length;
  process.stdout.write(`\r${done}/${COUNT} completed`);
  if (done >= COUNT) break;
  if (Date.now() - triggeredAt > 120_000) {
    console.error(`\nbench timed out; ${done}/${COUNT} completed`);
    process.exit(1);
  }
  await new Promise((r) => setTimeout(r, 250));
}
const drainedAt = Date.now();

const latencies = rows.map((r) => r.updatedAt - r.createdAt).sort((a, b) => a - b);
const pct = (p: number) => latencies[Math.min(latencies.length - 1, Math.floor((p / 100) * latencies.length))];
console.log(`\ndrained in ${drainedAt - startedAt}ms end-to-end (${((COUNT * 1000) / (drainedAt - startedAt)).toFixed(0)} runs/s)`);
console.log(`per-run trigger to completion: p50 ${pct(50)}ms  p95 ${pct(95)}ms  max ${latencies.at(-1)}ms`);
