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
import { formatMeasurement, scenarios, total } from "./meter-scenarios";

/** A second run on a queue shard and index shard an earlier run created. Lower as cuts land. */
const WARM_BUDGET = 281;
/** The first run in an environment: every object it touches is created. Lower as cuts land. */
const COLD_BUDGET = 850;

describe("row-write budget", () => {
  it("a 5-step run stays within its rows-written budget", async () => {
    const [cold, warm] = await scenarios["5 steps"]!();
    const coldRows = total(cold!.rows).written;
    const warmRows = total(warm!.rows).written;
    const report = `\n${formatMeasurement(cold!)}\n\n${formatMeasurement(warm!)}`;
    expect(warmRows, `warm 5-step run wrote ${warmRows} rows${report}`).toBeLessThanOrEqual(WARM_BUDGET);
    expect(coldRows, `cold 5-step run wrote ${coldRows} rows${report}`).toBeLessThanOrEqual(COLD_BUDGET);
  });
});
