/**
 * Metrics routes, the `metrics` namespace, and the typed client. The runs
 * series and the queue depth series both come back bucketed, and a sharded
 * queue reports one series with its shards summed.
 */
import { env, SELF } from "cloudflare:test";
import { queueShardDOName, shardIndexFor, type RunStatus } from "@runmill/engine";
import { describe, expect, it } from "vitest";
import { metrics, queues, type QueuesMetrics, type RunsMetrics } from "../src/index";
import { createClient } from "../src/client/index";
import type * as jobs from "./fixtures/worker";
import { spreadNoop } from "./fixtures/worker";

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

const client = createClient<typeof jobs>({
  url: BASE,
  apiKey: "rm_test_key",
  fetch: (input, init) => SELF.fetch(input, init),
});

/** Direct SDK calls use their own environment so their objects stay isolated. */
const envName = `metrics-${crypto.randomUUID().slice(0, 8)}`;
const testVars = () =>
  ({ ...(env as unknown as Record<string, unknown>), RUNMILL_ENV: envName }) as Record<
    string,
    unknown
  >;

/** A concurrency key that routes to one chosen shard of the `spread` queue. */
function keyForShard(shard: number, seed: string): string {
  for (let i = 0; ; i++) {
    const key = `${seed}-${i}`;
    if (shardIndexFor(key, 2) === shard) return key;
  }
}

const STATUSES: RunStatus[] = [
  "running",
  "waiting",
  "completed",
  "failed",
  "canceled",
  "pending-version",
];

describe("GET /api/metrics/runs", () => {
  it("returns a bucketed series, totals, and per-task stats", async () => {
    const res = await api("/api/metrics/runs?range=6h");
    expect(res.status).toBe(200);
    const { metrics: m } = (await res.json()) as { metrics: RunsMetrics };

    expect(m.range).toBe("6h");
    expect(m.bucketMs).toBe(900_000);
    expect(m.series).toHaveLength(24);
    expect(m.sampleCap).toBe(1000);
    // Buckets are contiguous, oldest first, and start on the bucket grid.
    for (let i = 0; i < m.series.length; i++) {
      expect(m.series[i]!.at).toBe(m.since + i * m.bucketMs);
      expect(Object.keys(m.series[i]!.counts).sort()).toEqual([...STATUSES].sort());
      const summed = STATUSES.reduce((n, s) => n + m.series[i]!.counts[s], 0);
      expect(m.series[i]!.total).toBe(summed);
    }
    // Totals equal the series summed, so a stat tile and the chart agree.
    for (const status of STATUSES) {
      expect(m.totals[status]).toBe(
        m.series.reduce((n, point) => n + point.counts[status], 0)
      );
    }
    for (const task of m.tasks) {
      expect(task.runs).toBeGreaterThan(0);
      expect(task.sampled).toBeLessThanOrEqual(task.runs);
      if (task.sampled > 0) expect(task.p95).toBeGreaterThanOrEqual(task.p50!);
    }
  });

  it("defaults to 24h when no range is given", async () => {
    const { metrics: m } = (await (await api("/api/metrics/runs")).json()) as {
      metrics: RunsMetrics;
    };
    expect(m.range).toBe("24h");
    expect(m.bucketMs).toBe(3_600_000);
    expect(m.series).toHaveLength(24);
  });

  it("rejects a range outside the accepted set", async () => {
    for (const range of ["7h", "1d", "abc", "24"]) {
      const res = await api(`/api/metrics/runs?range=${range}`);
      expect(res.status).toBe(400);
      expect(((await res.json()) as { error: string }).error).toContain("range must be one of");
    }
  });

  it("requires the API key", async () => {
    expect((await SELF.fetch(`${BASE}/api/metrics/runs`)).status).toBe(401);
  });
});

describe("GET /api/metrics/queues", () => {
  it("returns one depth series per known queue", async () => {
    const res = await api("/api/metrics/queues?range=6h");
    expect(res.status).toBe(200);
    const { metrics: m } = (await res.json()) as { metrics: QueuesMetrics };

    expect(m.range).toBe("6h");
    expect(m.bucketMs).toBe(60_000);
    expect(m.until - m.since).toBe(21_600_000);
    const names = m.queues.map((q) => q.name);
    expect(names).toEqual([...names].sort());
    expect(names).toContain("emails");
    // A configured queue no task points at is listed with no samples.
    expect(m.queues.find((q) => q.name === "metered")).toEqual({
      name: "metered",
      shards: 1,
      points: [],
    });
    expect(m.queues.find((q) => q.name === "spread")?.shards).toBe(2);
    for (const queue of m.queues) {
      expect(queue.points.map((p) => p.at)).toEqual(
        [...queue.points.map((p) => p.at)].sort((a, b) => a - b)
      );
      for (const point of queue.points) {
        expect(point.at % 60_000).toBe(0);
        expect(point.at).toBeGreaterThanOrEqual(m.since);
        expect(point.pending).toBeGreaterThanOrEqual(0);
        expect(point.executing).toBeGreaterThanOrEqual(0);
      }
    }
  });

  it("rejects a bad range and requires the API key", async () => {
    const bad = await api("/api/metrics/queues?range=90m");
    expect(bad.status).toBe(400);
    expect((await SELF.fetch(`${BASE}/api/metrics/queues`)).status).toBe(401);
  });

  it("sums the shards of a sharded queue into one series", async () => {
    const vars = testVars();
    // Pausing both shards keeps the triggers below pending and countable.
    await queues.pause("spread", { env: vars });

    const keys = [keyForShard(0, "depth"), keyForShard(1, "depth")];
    const held = [];
    for (const key of keys) {
      for (let i = 0; i < 2; i++) {
        held.push(await spreadNoop.trigger({ tag: key }, { concurrencyKey: key, env: vars }));
      }
    }

    // Move both shards to the same point inside one sample bucket, which makes
    // them record their depth in the same bucket. Each advance runs the
    // dispatch pass that samples, and a paused queue admits nothing, so the
    // pending counts stay put.
    const target = Math.floor(Date.now() / 60_000) * 60_000 + 5 * 60_000 + 30_000;
    for (const shard of [0, 1]) {
      const stub = env.RUNMILL.get(
        env.RUNMILL.idFromName(queueShardDOName(envName, "spread", shard))
      ) as unknown as { advanceClockTo(offsetMs: number): Promise<void> };
      await stub.advanceClockTo(target - Date.now());
    }

    const m = await metrics.queues({ range: "6h", env: vars });
    const spread = m.queues.find((q) => q.name === "spread")!;
    expect(spread.shards).toBe(2);
    const aligned = Math.floor(target / 60_000) * 60_000;
    // Two pending items per shard, summed onto the shared bucket.
    expect(spread.points.find((p) => p.at === aligned)).toEqual({
      at: aligned,
      pending: 4,
      executing: 0,
    });

    await queues.resume("spread", { env: vars });
    for (const run of held) expect(await run.result({ timeoutMs: 10_000 })).toContain("ok:depth-");
  }, 20_000);
});

describe("metrics through the typed client", () => {
  it("reads both series", async () => {
    const runs = await client.metrics.runs({ range: "12h" });
    expect(runs.range).toBe("12h");
    expect(runs.series).toHaveLength(24);

    const queueSeries = await client.metrics.queues();
    expect(queueSeries.range).toBe("24h");
    expect(queueSeries.queues.some((q) => q.name === "emails")).toBe(true);

    await expect(client.metrics.runs({ range: "3h" as "6h" })).rejects.toThrow(
      /range must be one of/
    );
  });
});
