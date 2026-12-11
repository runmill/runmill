/**
 * The cost of storage v26 on an object that already holds rows: the rung only
 * creates indexes, and each one is built in a single pass over its table on
 * the first wake after the deploy. Measures time and rows for a store at v25
 * holding K rows in each of the three tables the rung indexes, and the extra
 * rows a brand-new object writes when it bootstraps to v26 instead of v25.
 */
import { runInDurableObject } from "cloudflare:test";
import { describe, it } from "vitest";
import { DO_MIGRATIONS, bootstrapMeta, ensureFormat } from "../src/index";
import { fmt, sizes, stub } from "./lib";

/** Run `fn` with every statement's rows counted. */
function counted(sql: SqlStorage, fn: () => void): { read: number; written: number } {
  const orig = sql.exec.bind(sql);
  const cursors: Array<{ rowsRead: number; rowsWritten: number }> = [];
  (sql as any).exec = (...a: Parameters<SqlStorage["exec"]>) => {
    const c = orig(...a);
    cursors.push(c);
    return c;
  };
  try {
    fn();
  } finally {
    (sql as any).exec = orig;
  }
  let read = 0;
  let written = 0;
  for (const c of cursors) {
    read += c.rowsRead;
    written += c.rowsWritten;
  }
  return { read, written };
}

describe("storage v26 migration cost", () => {
  it("upgrading a v25 store that holds rows", async () => {
    const out: string[] = [];
    for (const K of sizes()) {
      const line = await runInDurableObject(stub(`bench-migrate-${K}-${Date.now()}`), async (_i, state) => {
        const sql = state.storage.sql;
        const meta = bootstrapMeta(sql);
        ensureFormat(meta, sql, DO_MIGRATIONS, 25);
        const now = Date.now();
        for (let done = 0; done < K; done += 10_000) {
          state.storage.transactionSync(() => {
            for (let i = done; i < Math.min(K, done + 10_000); i++) {
              const at = now - i;
              // Nine in ten index rows finished, the shape of a busy bucket,
              // and one in ten started by one of 50 schedules.
              sql.exec(
                `INSERT INTO index_run (run_id, task_id, status, created_at, updated_at, schedule_key)
                   VALUES (?, 't', ?, ?, ?, ?)`,
                `run_i${i}`,
                i % 10 === 0 ? "running" : "completed",
                at,
                at,
                i % 10 === 5 ? `t::s${i % 50}` : null
              );
              sql.exec(`INSERT INTO idem (key, run_id, expires_at) VALUES (?, ?, ?)`, `k${i}`, `run_d${i}`, at);
              // Half the queue waiting, across 100 lanes and the unkeyed one.
              sql.exec(
                `INSERT INTO queue_item (run_id, task_id, payload, score, state, started, enqueued_at, concurrency_key)
                   VALUES (?, 't', 'null', ?, ?, ?, ?, ?)`,
                `run_q${i}`,
                at,
                i % 2 ? "pending" : "executing",
                i % 7 === 0 ? 1 : 0,
                at,
                i % 101 === 0 ? null : `lane${i % 100}`
              );
            }
          });
        }
        const start = performance.now();
        const c = counted(sql, () => {
          ensureFormat(meta, sql, DO_MIGRATIONS, 26);
        });
        const ms = performance.now() - start;
        return (
          `v25 -> v26 with K=${String(K).padStart(6)} rows in each of index_run, idem, queue_item: ` +
          `${fmt(Math.round(ms))} ms, rows read=${c.read} written=${c.written}`
        );
      });
      console.log(line);
      out.push(line);
    }

    console.log(out.join("\n"));
  });

  it("upgrading a v29 queue shard to v30", async () => {
    // The v30 rung builds a record per lane from the items already queued,
    // in one pass. Half the items wait and half execute (a tenth of those
    // waiting have run a pass), with a few parked; `few` spreads them over
    // 100 keys and the unkeyed lane, `many` gives every ten items a key.
    const out: string[] = [];
    for (const K of sizes()) {
      for (const shape of ["few", "many"] as const) {
        const line = await runInDurableObject(stub(`bench-migrate30-${shape}-${K}-${Date.now()}`), async (_i, state) => {
          const sql = state.storage.sql;
          const meta = bootstrapMeta(sql);
          ensureFormat(meta, sql, DO_MIGRATIONS, 29);
          const now = Date.now();
          for (let done = 0; done < K; done += 10_000) {
            state.storage.transactionSync(() => {
              for (let i = done; i < Math.min(K, done + 10_000); i++) {
                const key = shape === "few" ? (i % 101 === 0 ? null : `lane${i % 100}`) : `lane${Math.floor(i / 10)}`;
                sql.exec(
                  `INSERT INTO queue_item (run_id, task_id, payload, score, state, started, enqueued_at, concurrency_key)
                     VALUES (?, 't', 'null', ?, ?, ?, ?, ?)`,
                  `run_q${i}`,
                  now - i,
                  i % 50 === 0 ? "parked" : i % 2 ? "pending" : "executing",
                  i % 2 === 0 || i % 10 === 1 ? 1 : 0,
                  now - i,
                  key
                );
              }
            });
          }
          const start = performance.now();
          const c = counted(sql, () => {
            ensureFormat(meta, sql, DO_MIGRATIONS, 30);
          });
          const ms = performance.now() - start;
          const lanes = Number(sql.exec(`SELECT COUNT(*) AS n FROM queue_lane`).toArray()[0]!.n);
          return (
            `v29 -> v30 ${shape.padEnd(4)} K=${String(K).padStart(7)} queue items, ${lanes} lanes: ` +
            `${fmt(Math.round(ms))} ms, rows read=${c.read} written=${c.written}`
          );
        });
        console.log(line);
        out.push(line);
      }
    }
    const fresh = async (to: number) =>
      runInDurableObject(stub(`bench-fresh-${to}-${Date.now()}`), async (_i, state) => {
        const sql = state.storage.sql;
        return counted(sql, () => ensureFormat(bootstrapMeta(sql), sql, DO_MIGRATIONS, to));
      });
    const at29 = await fresh(29);
    const at30 = await fresh(30);
    const line =
      `fresh object bootstrap: to v29 read=${at29.read} written=${at29.written}; ` +
      `to v30 read=${at30.read} written=${at30.written}`;
    console.log(line);
    out.push(line);
    console.log(out.join("\n"));
  });

  it("an object's first wake: fresh, and upgraded from v25 with empty tables", async () => {
    // Through the object's own transaction, as `#ensure` runs the ladder.
    const wake = async (name: string, from: number | null) =>
      runInDurableObject(stub(`${name}-${Date.now()}`), async (_i, state) => {
        const sql = state.storage.sql;
        if (from !== null) ensureFormat(bootstrapMeta(sql), sql, DO_MIGRATIONS, from);
        const before = sql.databaseSize;
        const c = counted(sql, () =>
          ensureFormat(bootstrapMeta(sql), sql, DO_MIGRATIONS, undefined, (apply) =>
            state.storage.transactionSync(apply)
          )
        );
        return { ...c, bytes: sql.databaseSize - before };
      });
    const fresh = await wake("bench-first-fresh", null);
    const upgraded = await wake("bench-first-v25", 25);
    const line =
      `fresh object to v${DO_MIGRATIONS.length}: read=${fresh.read} written=${fresh.written} ` +
      `bytes=${fresh.bytes}; v25 -> v${DO_MIGRATIONS.length} with empty tables: ` +
      `read=${upgraded.read} written=${upgraded.written} bytes=${upgraded.bytes}`;
    console.log(line);
  });
});
