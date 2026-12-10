/**
 * Admission reads only the lanes and items it can admit (storage v26). These
 * tests hold it to the admission it replaced: the same random queue states,
 * admitted once by the old algorithm on a v25 store (one ordered read of every
 * due item, then the lane rounds) and once by `admitDue` on the same rows
 * after the v26 rung, must produce the same items in the same order. The same
 * goes for the next wake and the "anything due" check the rate wake uses.
 */
import { env, runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { admitDue, laneOf, waitingWake, type Lane } from "../src/do/admission";
import { bootstrapMeta, DO_MIGRATIONS, ensureFormat, type RunId } from "../src/index";

let seq = 0;

/** A seeded generator, so a failure names a case that can be replayed. */
function rng(seed: number): () => number {
  let x = seed >>> 0 || 1;
  return () => {
    x ^= x << 13;
    x ^= x >>> 17;
    x ^= x << 5;
    return (x >>> 0) / 0x1_0000_0000;
  };
}

/** The admission a queue shard made before v26, verbatim apart from its inputs. */
function legacyAdmitDue(
  sql: SqlStorage,
  now: number,
  limit: number,
  budget: number,
  executingIn: Map<Lane, number>
): Array<{ runId: RunId; fresh: boolean }> {
  const executing = new Map(executingIn);
  const waiting = new Map<Lane, Array<{ runId: RunId; fresh: boolean }>>();
  for (const raw of sql
    .exec(
      `SELECT run_id, concurrency_key, started, metered FROM queue_item
         WHERE state = 'pending' AND score <= ?${budget === 0 ? " AND started = 1 AND metered IS NULL" : ""}
       ORDER BY score ASC`,
      now
    )
    .toArray()) {
    const r = raw as Record<string, unknown>;
    const lane = laneOf(r.concurrency_key);
    let items = waiting.get(lane);
    if (!items) waiting.set(lane, (items = []));
    items.push({ runId: String(r.run_id) as RunId, fresh: !r.started || Number(r.metered) === 1 });
  }
  const admitted: Array<{ runId: RunId; fresh: boolean }> = [];
  let spent = 0;
  const taken = new Map<Lane, number>();
  for (;;) {
    let progressed = false;
    for (const [lane, items] of waiting) {
      let at = taken.get(lane) ?? 0;
      while (at < items.length && items[at]!.fresh && spent >= budget) at++;
      taken.set(lane, at);
      if (at >= items.length) continue;
      const running = executing.get(lane) ?? 0;
      if (running >= limit) continue;
      const item = items[at]!;
      admitted.push(item);
      if (item.fresh) spent++;
      taken.set(lane, at + 1);
      executing.set(lane, running + 1);
      progressed = true;
    }
    if (!progressed) return admitted;
  }
}

const V26_INDEXES = [
  "index_run_updated",
  "index_run_expiry",
  "idem_run",
  "idem_expiry",
  "queue_item_lane",
  "queue_item_resumable",
  "queue_item_due",
];

interface Case {
  now: number;
  limit: number;
  budget: number;
  executing: Map<Lane, number>;
}

/** Fill `queue_item` with a random queue state and return the admission inputs. */
function randomState(sql: SqlStorage, seed: number): Case {
  const rand = rng(seed);
  const pick = <T>(xs: readonly T[]): T => xs[Math.floor(rand() * xs.length)]!;
  const now = 1_000_000;
  const lanes: Lane[] = [undefined, "a", "b", "c", "tenant-9", "z"].slice(0, 1 + Math.floor(rand() * 6));
  const limit = 1 + Math.floor(rand() * 6);
  const budget = pick([Number.POSITIVE_INFINITY, 0, 1, 2, 3, 5, 8]);
  const executing = new Map<Lane, number>();
  sql.exec(`DELETE FROM queue_item`);
  let n = 0;
  for (const lane of lanes) {
    const running = rand() < 0.2 ? limit : Math.floor(rand() * limit);
    if (running > 0) executing.set(lane, running);
    for (let i = 0; i < running; i++) {
      sql.exec(
        `INSERT INTO queue_item (run_id, task_id, payload, score, state, started, enqueued_at, concurrency_key, dispatch_ack, leased_at)
           VALUES (?, 't', 'null', ?, 'executing', 1, ?, ?, 1, ?)`,
        `run_x${seed}e${n++}`,
        now - 10,
        now - 10,
        lane ?? null,
        now
      );
    }
  }
  // Scores drawn from a narrow range so ties are common, around `now` so some
  // items are due and some are not, inserted in random order with run ids
  // that do not sort the way they were inserted.
  const count = Math.floor(rand() * 60);
  for (let i = 0; i < count; i++) {
    const started = rand() < 0.35 ? 1 : 0;
    const metered = started === 1 && rand() < 0.3 ? 1 : null;
    const state = rand() < 0.92 ? "pending" : pick(["parked", "executing"]);
    sql.exec(
      `INSERT INTO queue_item (run_id, task_id, payload, score, state, started, enqueued_at, concurrency_key, metered, dispatch_ack, leased_at)
         VALUES (?, 't', 'null', ?, ?, ?, ?, ?, ?, ?, ?)`,
      `run_${Math.floor(rand() * 1e9).toString(36)}s${seed}i${i}`,
      now - 8 + Math.floor(rand() * 12),
      state,
      started,
      now - 20,
      pick(lanes) ?? null,
      metered,
      // Equal scores are ordered by these two in the old read's index, so
      // they vary independently of anything else, including combinations a
      // live queue would not produce.
      rand() < 0.7 ? started : 1 - started,
      state === "executing" ? now : rand() < 0.5 ? null : now - Math.floor(rand() * 4)
    );
  }
  // Executing items above were drawn into lanes at random too; count them
  // all, the way the queue does before it admits.
  executing.clear();
  for (const r of sql
    .exec(`SELECT concurrency_key AS k, COUNT(*) AS n FROM queue_item WHERE state = 'executing' GROUP BY k`)
    .toArray()) {
    executing.set(laneOf(r.k), Number(r.n));
  }
  return { now, limit, budget, executing };
}

describe("admission against the admission it replaced", () => {
  it("admits the same items in the same order, and wakes at the same time", async () => {
    const ns = env.RUNMILL;
    const stub = ns.get(ns.idFromName(`admission-diff-${++seq}`));
    const outcome = await runInDurableObject(stub, async (_instance, state) => {
      const sql = state.storage.sql;
      const meta = bootstrapMeta(sql);
      ensureFormat(meta, sql, DO_MIGRATIONS, 25);
      const rung26 = DO_MIGRATIONS.find((m) => m.to === 26)!;
      let admittedTotal = 0;
      let cases = 0;
      // Cases where nothing is due, which admission answers from one seek
      // without walking the lanes.
      let noneDue = 0;
      for (let seed = 1; seed <= 600; seed++) {
        // The old read runs on the old schema, so its plan (and with it the
        // order of equal scores) is the one a v25 shard used.
        for (const index of V26_INDEXES) sql.exec(`DROP INDEX IF EXISTS ${index}`);
        const c = randomState(sql, seed);
        const before = legacyAdmitDue(sql, c.now, c.limit, c.budget, c.executing);
        const legacyNext = sql
          .exec(`SELECT MIN(score) AS s FROM queue_item WHERE state = 'pending' AND score > ?`, c.now)
          .toArray()[0]!.s;
        const legacyDue = Number(
          sql
            .exec(`SELECT COUNT(*) AS n FROM queue_item WHERE state = 'pending' AND score <= ?`, c.now)
            .toArray()[0]!.n
        );
        rung26.up(sql);
        const after = admitDue(sql, c.now, { limit: c.limit, budget: c.budget, executing: c.executing });
        const wake = waitingWake(sql, c.now);
        const label = `seed ${seed}`;
        if (JSON.stringify(after) !== JSON.stringify(before)) {
          const rows = sql
            .exec(
              `SELECT rowid, run_id, concurrency_key AS k, score, state, started, metered FROM queue_item ORDER BY state, score, rowid`
            )
            .toArray();
          return { label, before, after, c: { ...c, executing: [...c.executing] }, rows };
        }
        if (wake.nextScore !== (legacyNext === null ? undefined : Number(legacyNext))) {
          return { label, legacyNext, wake };
        }
        if (wake.anyDue !== legacyDue > 0) return { label, legacyDue, wake };
        admittedTotal += before.length;
        if (legacyDue === 0) noneDue++;
        cases++;
      }
      return { cases, admittedTotal, noneDue };
    });
    expect(outcome).toMatchObject({ cases: 600 });
    // The cases exercised admission, not just empty queues.
    expect((outcome as { admittedTotal: number }).admittedTotal).toBeGreaterThan(400);
    expect((outcome as { noneDue: number }).noneDue).toBeGreaterThan(0);
  });
});
