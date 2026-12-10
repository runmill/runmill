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
              // Nine in ten index rows finished, the shape of a busy bucket.
              sql.exec(
                `INSERT INTO index_run (run_id, task_id, status, created_at, updated_at)
                   VALUES (?, 't', ?, ?, ?)`,
                `run_i${i}`,
                i % 10 === 0 ? "running" : "completed",
                at,
                at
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

    const fresh = async (to: number) =>
      runInDurableObject(stub(`bench-fresh-${to}-${Date.now()}`), async (_i, state) => {
        const sql = state.storage.sql;
        return counted(sql, () => ensureFormat(bootstrapMeta(sql), sql, DO_MIGRATIONS, to));
      });
    const at25 = await fresh(25);
    const at26 = await fresh(26);
    const line =
      `fresh object bootstrap: to v25 read=${at25.read} written=${at25.written}; ` +
      `to v26 read=${at26.read} written=${at26.written}`;
    console.log(line);
    out.push(line);
    console.log(out.join("\n"));
  });
});
