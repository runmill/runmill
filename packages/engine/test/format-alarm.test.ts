/**
 * An object whose storage this engine cannot open keeps its alarm.
 *
 * After a rollback, storage a newer engine migrated is refused by every entry
 * point, the alarm included. An alarm that throws is retried a few times by
 * the platform and then never fires again, so a sleeping run, a schedule, or a
 * finished run's retention would be lost for good. The alarm instead puts
 * itself back a minute out and does nothing else, until an engine that can
 * read the storage is deployed again. A rung that throws partway is handled
 * the same way.
 */
import { env, runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import superjson from "superjson";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { ENGINE_FORMAT_VERSION, queueDOName, setLegacyLayout, type QueueStats, type RunId } from "../src/index";

declare module "cloudflare:test" {
  interface ProvidedEnv {
    RUNMILL: DurableObjectNamespace;
  }
}

interface QueueStub {
  enqueue(item: {
    env: string;
    queue: string;
    taskId: string;
    payload: string;
    runId?: RunId;
    delay?: number;
  }): Promise<{ runId: RunId; deduplicated: boolean }>;
  stats(): Promise<QueueStats>;
}

let uniq = 0;
let testEnv = "";
beforeEach(() => {
  testEnv = `fmtalarm${++uniq}`;
});

const QUEUE = "solo";
const queue = () => env.RUNMILL.get(env.RUNMILL.idFromName(queueDOName(testEnv, QUEUE)));

/** Change the object's storage, then drop the instance so the next call reopens it. */
async function rewrite(change: (sql: SqlStorage) => void): Promise<void> {
  await reopened(() => runInDurableObject(queue(), async (_i, state) => change(state.storage.sql)));
  await runInDurableObject(queue(), async (_i, state) => {
    try {
      state.abort("reopen");
    } catch {
      // abort() throws by design once it has scheduled the reset.
    }
  }).catch(() => {});
}

const pendingAlarm = () =>
  reopened(() => runInDurableObject(queue(), async (_i, state) => state.storage.getAlarm()));

/** Retry a call that lands on the instance `rewrite` dropped. */
async function reopened<T>(call: () => Promise<T>): Promise<T> {
  for (let i = 0; ; i++) {
    try {
      return await call();
    } catch (err) {
      if (i >= 5 || !/reopen|outputGateBroken/i.test(String(err))) throw err;
    }
  }
}

/** Fire the alarm, as the platform would. */
const fire = () => reopened(() => runDurableObjectAlarm(queue()));

/** A queue holding one item delayed past now, whose alarm is the only thing that will start it. */
async function delayedItem(): Promise<void> {
  const stub = queue();
  const q = stub as unknown as QueueStub;
  const { runId } = await q.enqueue({
    env: testEnv,
    queue: QUEUE,
    taskId: "simple",
    payload: superjson.stringify({}),
    delay: 30_000,
  });
  expect(runId).toBeTruthy();
  expect(await pendingAlarm()).not.toBeNull();
}

/** Move the object's clock past the item's delay without running anything. */
const pastDelay = (sql: SqlStorage) =>
  sql.exec(`INSERT OR REPLACE INTO _rm_meta (key, value) VALUES ('clock_offset', '31000')`);

async function drained(): Promise<void> {
  const deadline = Date.now() + 20_000;
  for (;;) {
    const s = await reopened(() => (queue() as unknown as QueueStub).stats());
    if (s.pending === 0 && s.executing === 0) return;
    if (Date.now() > deadline) throw new Error(`queue never drained: ${JSON.stringify(s)}`);
    await new Promise((r) => setTimeout(r, 20));
  }
}

describe("an alarm on storage this engine cannot open", () => {
  it("keeps re-arming while the storage is newer, and runs once it can be read", async () => {
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      await delayedItem();
      await rewrite((sql) => {
        pastDelay(sql);
        sql.exec(
          `UPDATE _rm_meta SET value = ? WHERE key = 'format_version'`,
          String(ENGINE_FORMAT_VERSION + 1)
        );
      });
      const before = Date.now();
      for (let i = 0; i < 8; i++) {
        expect(await fire()).toBe(true);
        const at = await pendingAlarm();
        // Put back about a minute out, every time.
        expect(at).not.toBeNull();
        expect(at!).toBeGreaterThanOrEqual(before + 50_000);
      }
      // Nothing else was touched: the version is the newer one still.
      const version = await reopened(() => runInDurableObject(queue(), async (_i, state) =>
        state.storage.sql.exec(`SELECT value FROM _rm_meta WHERE key = 'format_version'`).one().value
      ));
      expect(version).toBe(String(ENGINE_FORMAT_VERSION + 1));
      // Every refusal was logged.
      expect(errors.mock.calls.filter((c) => /storage format/.test(String(c.join(" ")))).length).toBe(8);

      // The newer engine is deployed again (here: the storage is put back to
      // a version this engine reads), and the next firing does the work.
      await rewrite((sql) =>
        sql.exec(
          `UPDATE _rm_meta SET value = ? WHERE key = 'format_version'`,
          String(ENGINE_FORMAT_VERSION)
        )
      );
      expect(await fire()).toBe(true);
      await drained();
    } finally {
      errors.mockRestore();
    }
  });

  it("keeps re-arming while a rung throws partway, and migrates once it can", async () => {
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      // An object the ladder built, which holds the table rung 31 changes.
      setLegacyLayout(testEnv, true);
      await delayedItem();
      // Claim v30 while v31's columns are already there: rung 31 adds them again
      // without a guard and throws on every wake, as a rung that fails would.
      await rewrite((sql) => {
        pastDelay(sql);
        sql.exec(`UPDATE _rm_meta SET value = '30' WHERE key = 'format_version'`);
      });
      for (let i = 0; i < 3; i++) {
        expect(await fire()).toBe(true);
        expect(await pendingAlarm()).not.toBeNull();
      }
      expect(errors.mock.calls.some((c) => /duplicate column/i.test(String(c.join(" "))))).toBe(true);

      // Whatever made the rung fail is gone (here: the columns it adds).
      await rewrite((sql) => {
        sql.exec(`DROP INDEX schedule_registry_due`);
        sql.exec(`ALTER TABLE schedule_registry DROP COLUMN due_at`);
        sql.exec(`ALTER TABLE schedule_registry DROP COLUMN version`);
      });
      expect(await fire()).toBe(true);
      await drained();
      const version = await reopened(() => runInDurableObject(queue(), async (_i, state) =>
        state.storage.sql.exec(`SELECT value FROM _rm_meta WHERE key = 'format_version'`).one().value
      ));
      expect(version).toBe(String(ENGINE_FORMAT_VERSION));
    } finally {
      errors.mockRestore();
    }
  });
});
