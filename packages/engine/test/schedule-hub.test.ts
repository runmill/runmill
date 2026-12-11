/**
 * The alert hub's schedule registry at scale, and the lease each schedule
 * holds on it.
 *
 * Every active schedule has one row on the hub, so nothing the hub does per
 * registration or per sweep may read rows in proportion to the registry: a
 * registration reads its own row and a sweep reads the rows that are overdue,
 * through an index, a batch at a time. These tests seed 100,000 rows and count
 * the rows each statement reads.
 */
import { env, runInDurableObject } from "cloudflare:test";
import superjson from "superjson";
import { beforeEach, describe, expect, it } from "vitest";
import { alertDOName, parseDuration, scheduleDOName, type ScheduleState } from "../src/index";

declare module "cloudflare:test" {
  interface ProvidedEnv {
    RUNMILL: DurableObjectNamespace;
  }
}

const REGISTRY = 100_000;

interface HubStub {
  registerSchedule(args: Record<string, unknown>): Promise<unknown>;
  advanceClock(ms: number): Promise<void>;
}

interface ScheduleStub {
  configureSchedule(args: Record<string, unknown>): Promise<ScheduleState>;
  scheduleState(): Promise<ScheduleState>;
  advanceClock(ms: number): Promise<void>;
}

let uniq = 0;
let testEnv = "";
beforeEach(() => {
  testEnv = `shub${++uniq}-${crypto.randomUUID().slice(0, 6)}`;
});

const ns = () => env.RUNMILL;
const hubStub = () => ns().get(ns().idFromName(alertDOName(testEnv))) as unknown as HubStub;
const scheduleStub = (key: string) =>
  ns().get(ns().idFromName(scheduleDOName(testEnv, key))) as unknown as ScheduleStub;

/** Wrap the hub's `sql.exec` so every statement's rows read are counted. */
async function instrument(stub: unknown): Promise<void> {
  await runInDurableObject(stub as DurableObjectStub, async (_i, state) => {
    const sql = state.storage.sql as unknown as Record<string, unknown> & {
      exec: (...a: unknown[]) => { rowsRead: number; rowsWritten: number };
    };
    if (sql.__orig) return;
    sql.__orig = sql.exec;
    sql.__cursors = [];
    sql.exec = function (...a: unknown[]) {
      const c = (sql.__orig as (...b: unknown[]) => { rowsRead: number })(...a);
      (sql.__cursors as unknown[]).push([String(a[0]).replace(/\s+/g, " ").slice(0, 80), c]);
      return c as never;
    }.bind(sql) as never;
  });
}

/** Rows read and written since the last call, with the heaviest statement. */
async function take(stub: unknown): Promise<{ read: number; written: number; top: string }> {
  return runInDurableObject(stub as DurableObjectStub, async (_i, state) => {
    const sql = state.storage.sql as unknown as { __cursors?: Array<[string, { rowsRead: number; rowsWritten: number }]> };
    let read = 0;
    let written = 0;
    let top = ["", 0] as [string, number];
    for (const [text, c] of sql.__cursors ?? []) {
      read += c.rowsRead;
      written += c.rowsWritten;
      if (c.rowsRead > top[1]) top = [text, c.rowsRead];
    }
    sql.__cursors = [];
    return { read, written, top: `${top[1]} "${top[0]}"` };
  });
}

/** Seed `count` registry rows, all due far in the future, through the unwrapped `exec`. */
async function seedRegistry(count: number, dueAt: (i: number) => number): Promise<void> {
  await runInDurableObject(hubStub() as unknown as DurableObjectStub, async (_i, state) => {
    const sql = state.storage.sql as unknown as { __orig?: SqlStorage["exec"]; exec: SqlStorage["exec"] };
    const exec = (sql.__orig ?? sql.exec).bind(state.storage.sql);
    const cols = exec(`SELECT name FROM pragma_table_info('schedule_registry')`)
      .toArray()
      .map((r) => String(r.name));
    const leased = cols.includes("due_at");
    for (let done = 0; done < count; done += 10_000) {
      state.storage.transactionSync(() => {
        for (let i = done; i < Math.min(count, done + 10_000); i++) {
          const at = dueAt(i);
          if (leased) {
            exec(
              `INSERT INTO schedule_registry (key, task_id, next_tick, updated_at, due_at) VALUES (?, 'tick-log', ?, 0, ?)`,
              `tick-log::seed-${i}`,
              at,
              at
            );
          } else {
            exec(
              `INSERT INTO schedule_registry (key, task_id, next_tick, updated_at) VALUES (?, 'tick-log', ?, 0)`,
              `tick-log::seed-${i}`,
              at
            );
          }
        }
      });
    }
  });
}

const create = (id: string, everyMs = parseDuration("1h")) =>
  scheduleStub(`tick-log::${id}`).configureSchedule({
    env: testEnv,
    key: `tick-log::${id}`,
    taskId: "tick-log",
    queue: "tick-log",
    everyMs,
    payloadJson: superjson.stringify({ scheduledAt: new Date(0) }),
    id,
  });

describe("the hub at 100,000 registered schedules", () => {
  it("a registration reads a handful of rows, not the registry", async () => {
    // Give the hub its identity and tables with one real schedule.
    await create("first");
    await seedRegistry(REGISTRY, (i) => Date.now() + 30 * 86_400_000 + i);
    await instrument(hubStub());
    await take(hubStub());
    await create("second");
    const cost = await take(hubStub());
    expect(cost.read, cost.top).toBeLessThan(50);
  }, 300_000);

  it("a sweep reads the overdue rows and not the rest", async () => {
    await create("first");
    // 100,000 rows due in a month, none overdue.
    await seedRegistry(REGISTRY, (i) => Date.now() + 30 * 86_400_000 + i);
    await instrument(hubStub());
    await take(hubStub());
    await hubStub().advanceClock(parseDuration("2h") + 1000);
    const cost = await take(hubStub());
    // The one real schedule is overdue on the hub's clock and is kicked: its
    // row, the kick's rewrite of it, and the hub's own bookkeeping.
    expect(cost.read, cost.top).toBeLessThan(50);
  }, 300_000);
});
