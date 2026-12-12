/**
 * Row-write budget for a simple run: five `step.do` steps, counted on every
 * object the run touches (run, queue shard, index shard, queue directory) with
 * the cursor counters Cloudflare bills by, plus one row per `setAlarm`.
 *
 * The budgets are today's measured numbers. They are ceilings, not targets:
 * lower each one to the new measurement as cuts land, so a change that adds
 * writes back fails here. `write-costs.test.ts` prints where the rows go.
 */
import { describe, expect, it } from "vitest";
import { formatMeasurement, IDENTITY_KEYS, scenarios, total } from "./meter-scenarios";
import type { MeterRow } from "./meter";
import { ROLE_TABLES } from "../src/do/layout";

/**
 * A second run on a queue shard and index shard an earlier run created. Lower as cuts land.
 * Measured 82, or 83 when the run's dispatch opens a new queue depth bucket
 * (one `queue_depth` row, by the clock); the first run always opens one.
 */
const WARM_BUDGET = 83;
/** The first run in an environment: every object it touches is created. Lower as cuts land. */
const COLD_BUDGET = 131;

/**
 * Rows a new object of each role writes to create its storage and record its
 * identity: its eager tables and their indexes, the format row and the
 * object row. A lazy table, created when first written, is not part of it.
 */
const NEW_OBJECT_BUDGET: Record<string, number> = {
  run: 15,
  queue: 29,
  index: 9,
  queuedir: 6,
  token: 4,
  tokendir: 7,
  tag: 9,
  schedule: 4,
  alert: 15,
  // Each also writes a `do_role` row for engines before format 32 (see
  // `#create`).
  schedowner: 10,
  schedshard: 10,
};

describe("row-write budget", () => {
  it("a 5-step run stays within its rows-written budget", async () => {
    const [cold, warm] = await scenarios["5 steps"]!();
    const coldRows = total(cold!.rows).written;
    const warmRows = total(warm!.rows).written;
    const report = `\n${formatMeasurement(cold!)}\n\n${formatMeasurement(warm!)}`;
    expect(warmRows, `warm 5-step run wrote ${warmRows} rows${report}`).toBeLessThanOrEqual(WARM_BUDGET);
    expect(coldRows, `cold 5-step run wrote ${coldRows} rows${report}`).toBeLessThanOrEqual(COLD_BUDGET);
  });

  it("a new object of each role writes its schema and identity within budget", async () => {
    // A lazy table is created when first written, not with the object.
    const lazy = new Set<string>(Object.values(ROLE_TABLES).flatMap((t) => [...t.lazy]));
    const creation = (r: MeterRow) =>
      (r.schema && !lazy.has(r.table)) || (!!r.metaKey && IDENTITY_KEYS.has(r.metaKey));
    const worst = new Map<string, number>();
    // A 5-step run creates a run, a queue shard, an index shard and the
    // queue directory; a token wait a token; two tags two tag objects; a
    // schedule's configuration (the first measurement of its scenario) the
    // schedule, the alert hub and two directories.
    for (const name of ["5 steps", "token wait", "tags + metadata", "schedule tick"]) {
      const [cold] = await scenarios[name]!();
      const byObject = new Map<string, { role: string; rows: number }>();
      for (const r of cold!.rows) {
        if (!creation(r)) continue;
        const o = byObject.get(r.obj) ?? { role: r.role, rows: 0 };
        o.rows += r.written;
        byObject.set(r.obj, o);
      }
      for (const { role, rows } of byObject.values()) worst.set(role, Math.max(worst.get(role) ?? 0, rows));
    }
    for (const [role, budget] of Object.entries(NEW_OBJECT_BUDGET)) {
      const rows = worst.get(role);
      expect(rows, `no new ${role} object was measured`).toBeDefined();
      expect(rows, `a new ${role} object wrote ${rows} rows of schema and identity`).toBeLessThanOrEqual(budget);
    }
    // Printed so a cut can lower the budgets to what it measures.
    console.log(`new object schema + identity rows: ${JSON.stringify(Object.fromEntries(worst))}`);
  });
});
