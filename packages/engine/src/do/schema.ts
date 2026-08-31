import type { Migration, FormatMeta } from "../storage/format";
import type { MemoEntry, MemoStore } from "../replay/types";
import type { SerializedError } from "../serialize";

/**
 * Durable Object storage migrations. The engine creates `_rm_meta` separately
 * because that table records the current migration version.
 */
export const DO_MIGRATIONS: Migration<SqlStorage>[] = [
  {
    to: 1,
    describe: "initial run + memo schema",
    up: (sql) => {
      sql.exec(`
        CREATE TABLE IF NOT EXISTS run (
          id TEXT PRIMARY KEY,
          task_id TEXT NOT NULL,
          status TEXT NOT NULL,
          payload TEXT NOT NULL,
          output TEXT,
          error TEXT,
          run_attempts INTEGER NOT NULL DEFAULT 0,
          run_format INTEGER NOT NULL,
          created_at INTEGER NOT NULL,
          updated_at INTEGER NOT NULL
        )`);
      sql.exec(`
        CREATE TABLE IF NOT EXISTS queue_item (
          run_id TEXT PRIMARY KEY,
          task_id TEXT NOT NULL,
          payload TEXT,
          score INTEGER NOT NULL,
          state TEXT NOT NULL,
          started INTEGER NOT NULL DEFAULT 0,
          parent TEXT,
          leased_at INTEGER,
          enqueued_at INTEGER NOT NULL
        )`);
      sql.exec(`
        CREATE TABLE IF NOT EXISTS idem (
          key TEXT PRIMARY KEY,
          run_id TEXT NOT NULL,
          expires_at INTEGER NOT NULL
        )`);
      sql.exec(`
        CREATE TABLE IF NOT EXISTS index_run (
          run_id TEXT PRIMARY KEY,
          task_id TEXT NOT NULL,
          status TEXT NOT NULL,
          queue TEXT,
          error_name TEXT,
          created_at INTEGER NOT NULL,
          updated_at INTEGER NOT NULL
        )`);
      sql.exec(`
        CREATE TABLE IF NOT EXISTS logs (
          seq INTEGER PRIMARY KEY AUTOINCREMENT,
          pass INTEGER NOT NULL,
          level TEXT NOT NULL,
          message TEXT NOT NULL,
          data TEXT,
          at INTEGER NOT NULL
        )`);
      sql.exec(`
        CREATE TABLE IF NOT EXISTS run_metadata (
          key TEXT PRIMARY KEY,
          value TEXT NOT NULL
        )`);
      sql.exec(`
        CREATE TABLE IF NOT EXISTS memo (
          key TEXT PRIMARY KEY,
          id TEXT NOT NULL,
          kind TEXT NOT NULL,
          seq INTEGER NOT NULL,
          status TEXT NOT NULL,
          attempts INTEGER NOT NULL,
          result TEXT,
          error TEXT,
          resume_at INTEGER,
          token_id TEXT,
          aborted INTEGER NOT NULL DEFAULT 0,
          created_at INTEGER NOT NULL
        )`);
    },
  },
  {
    to: 2,
    describe: "tags on runs and queue items",
    up: (sql) => {
      sql.exec(`ALTER TABLE run ADD COLUMN tags TEXT`);
      sql.exec(`ALTER TABLE queue_item ADD COLUMN tags TEXT`);
    },
  },
  {
    to: 3,
    describe: "persisted run streams",
    up: (sql) => {
      sql.exec(`
        CREATE TABLE IF NOT EXISTS stream_chunk (
          stream TEXT NOT NULL,
          idx INTEGER NOT NULL,
          data TEXT NOT NULL,
          at INTEGER NOT NULL,
          PRIMARY KEY (stream, idx)
        )`);
    },
  },
  {
    to: 4,
    describe: "alert throttle groups and delivery activity",
    up: (sql) => {
      sql.exec(`
        CREATE TABLE IF NOT EXISTS alert_group (
          key TEXT PRIMARY KEY,
          rule_idx INTEGER NOT NULL,
          window_start INTEGER NOT NULL,
          suppressed INTEGER NOT NULL,
          last_event TEXT NOT NULL,
          digest_at INTEGER NOT NULL
        )`);
      sql.exec(`
        CREATE TABLE IF NOT EXISTS alert_activity (
          seq INTEGER PRIMARY KEY AUTOINCREMENT,
          at INTEGER NOT NULL,
          kind TEXT NOT NULL,
          event_type TEXT NOT NULL,
          channel TEXT NOT NULL,
          status TEXT NOT NULL,
          detail TEXT
        )`);
    },
  },
  {
    to: 5,
    describe: "replay source on queue items",
    up: (sql) => {
      sql.exec(`ALTER TABLE queue_item ADD COLUMN replay_of TEXT`);
    },
  },
  {
    to: 6,
    describe: "concurrency key on queue items",
    up: (sql) => {
      sql.exec(`ALTER TABLE queue_item ADD COLUMN concurrency_key TEXT`);
    },
  },
  {
    to: 7,
    describe: "alert acknowledgement, delivery outbox, and schedule registry",
    up: (sql) => {
      sql.exec(`ALTER TABLE alert_group ADD COLUMN acked INTEGER DEFAULT 0`);
      sql.exec(`ALTER TABLE alert_group ADD COLUMN snoozed_until INTEGER`);
      sql.exec(`
        CREATE TABLE IF NOT EXISTS alert_outbox (
          seq INTEGER PRIMARY KEY AUTOINCREMENT,
          due_at INTEGER NOT NULL,
          attempts INTEGER NOT NULL,
          channel TEXT NOT NULL,
          delivery TEXT NOT NULL
        )`);
      sql.exec(`
        CREATE TABLE IF NOT EXISTS schedule_registry (
          key TEXT PRIMARY KEY,
          task_id TEXT,
          next_tick INTEGER NOT NULL,
          updated_at INTEGER NOT NULL
        )`);
    },
  },
  {
    to: 8,
    describe: "buffered waitpoint completions on token directories",
    up: (sql) => {
      sql.exec(`
        CREATE TABLE IF NOT EXISTS token_result (
          key TEXT PRIMARY KEY,
          result TEXT NOT NULL,
          completed_at INTEGER NOT NULL,
          expires_at INTEGER NOT NULL
        )`);
    },
  },
  {
    to: 9,
    describe: "run lifecycle timestamps, attempt records, spans, and children",
    up: (sql) => {
      sql.exec(`ALTER TABLE run ADD COLUMN dequeued_at INTEGER`);
      sql.exec(`ALTER TABLE run ADD COLUMN started_at INTEGER`);
      sql.exec(`ALTER TABLE run ADD COLUMN finished_at INTEGER`);
      sql.exec(`
        CREATE TABLE IF NOT EXISTS run_attempt (
          attempt INTEGER PRIMARY KEY,
          started_at INTEGER NOT NULL,
          ended_at INTEGER,
          error TEXT
        )`);
      // Timings live beside the memo instead of inside it: the memo holds one
      // row per operation and would lose every execution but the last, while a
      // waterfall needs each retry. `memo_key` plus `execution` is unique, so a
      // step retried three times keeps three rows and a wait keeps one across
      // the passes that park and resume it. The executor reports boundaries
      // through a synchronous hook, so nothing here adds an await to a pass.
      sql.exec(`
        CREATE TABLE IF NOT EXISTS run_span (
          seq INTEGER PRIMARY KEY AUTOINCREMENT,
          kind TEXT NOT NULL,
          memo_key TEXT NOT NULL,
          name TEXT NOT NULL,
          execution INTEGER NOT NULL,
          attempt INTEGER NOT NULL,
          pass INTEGER NOT NULL,
          started_at INTEGER NOT NULL,
          ended_at INTEGER,
          status TEXT NOT NULL,
          error TEXT,
          child_run_id TEXT,
          resume_at INTEGER,
          token_id TEXT
        )`);
      sql.exec(
        `CREATE UNIQUE INDEX IF NOT EXISTS run_span_memo ON run_span (memo_key, execution)`
      );
      sql.exec(`
        CREATE TABLE IF NOT EXISTS run_child (
          run_id TEXT PRIMARY KEY,
          task_id TEXT NOT NULL,
          created_at INTEGER NOT NULL,
          waited INTEGER NOT NULL DEFAULT 0
        )`);
    },
  },
  {
    to: 10,
    describe: "index row duration stamps and queue depth samples",
    up: (sql) => {
      // Index and tag objects share this table. The stamps let the metrics
      // plane compute per-task durations without opening one run object per
      // row. Rows written before v10 keep NULLs and drop out of percentiles.
      sql.exec(`ALTER TABLE index_run ADD COLUMN started_at INTEGER`);
      sql.exec(`ALTER TABLE index_run ADD COLUMN finished_at INTEGER`);
      // Ring buffer of queue depth readings, one row per sample bucket. The
      // queue trims it to the newest QUEUE_DEPTH_SAMPLES rows on every write,
      // so the table never grows past that.
      sql.exec(`
        CREATE TABLE IF NOT EXISTS queue_depth (
          at INTEGER PRIMARY KEY,
          pending INTEGER NOT NULL,
          executing INTEGER NOT NULL
        )`);
    },
  },
  {
    to: 11,
    describe: "index row parentage, lane, and schedule origin",
    up: (sql) => {
      // Index and tag objects share this table, as they do for the v10 stamps.
      // These three answer the runs list's root-only, concurrency key, and
      // schedule filters without opening a run object per row. Rows written
      // before v11 keep NULLs, so they never match those filters.
      sql.exec(`ALTER TABLE index_run ADD COLUMN parent_run_id TEXT`);
      sql.exec(`ALTER TABLE index_run ADD COLUMN concurrency_key TEXT`);
      sql.exec(`ALTER TABLE index_run ADD COLUMN schedule_key TEXT`);
      // A queue item carries the run that triggered it and that run's root
      // down to the run object, which stamps both as metadata at start. The
      // root travels with the item because a run cannot read its parent's
      // root without a sub-request.
      sql.exec(`ALTER TABLE queue_item ADD COLUMN parent_run_id TEXT`);
      sql.exec(`ALTER TABLE queue_item ADD COLUMN root_run_id TEXT`);
    },
  },
  {
    to: 12,
    describe: "index row tags and attempt count",
    up: (sql) => {
      // Index and tag objects share this table, as they do for the v10 and v11
      // columns. `tags` holds the run's tag list as a JSON array, so the runs
      // list can show a chip per tag without opening one run object per row.
      // `attempts` holds the number of task body attempts the run has opened.
      // Rows written before v12 keep NULLs and show nothing.
      sql.exec(`ALTER TABLE index_run ADD COLUMN tags TEXT`);
      sql.exec(`ALTER TABLE index_run ADD COLUMN attempts INTEGER`);
    },
  },
  {
    to: 13,
    describe: "waitpoint token directory",
    up: (sql) => {
      // 1. One row per waitpoint token that is still open in the environment,
      //    on the one object with the `tokendir` role. `state` is either
      //    `outstanding` (nothing has completed it yet) or `buffered` (a
      //    completion arrived before any run parked on the id, and the token
      //    object is holding it). Rows are written best effort off the
      //    correctness path, so the listing can lag but nothing depends on it.
      //    `run_id` and `task_id` stay NULL for a token minted outside a run
      //    that no run has parked on yet.
      sql.exec(`
        CREATE TABLE IF NOT EXISTS token_directory (
          token_id TEXT PRIMARY KEY,
          run_id TEXT,
          task_id TEXT,
          state TEXT NOT NULL,
          created_at INTEGER NOT NULL,
          timeout_at INTEGER,
          updated_at INTEGER NOT NULL
        )`);
      // 2. Listings come back newest first and the row cap drops the oldest,
      //    so both orderings read this index instead of sorting the table.
      sql.exec(
        `CREATE INDEX IF NOT EXISTS token_directory_created ON token_directory (created_at)`
      );
    },
  },
  {
    to: 14,
    describe: "batch grouping on queue items and index rows",
    up: (sql) => {
      // A batch trigger mints one id and stamps it on every member. The queue
      // item carries it down to the run object, the way v11 carries parentage,
      // because the run cannot ask the batch call what it was part of.
      sql.exec(`ALTER TABLE queue_item ADD COLUMN batch_id TEXT`);
      // Index and tag objects share this table. `batch_key` answers the runs
      // list's batch filter and is what the batch listing groups by. Rows
      // written before v14 keep NULL, so they belong to no batch.
      sql.exec(`ALTER TABLE index_run ADD COLUMN batch_key TEXT`);
    },
  },
  {
    to: 15,
    describe: "batch objects, their members, and batch-settled queue items",
    up: (sql) => {
      // 1. One row per batch, on the one object with the `batch` role. The
      //    caller streams members in, seals the batch with its final total,
      //    and the counters below decide when every member has settled. A
      //    batch with no waiting parent leaves `parent_token` NULL and simply
      //    records outcomes; one with a parent completes a single waitpoint on
      //    it, which is what makes the parent wake once for the whole batch.
      sql.exec(`
        CREATE TABLE IF NOT EXISTS batch_meta (
          batch_id TEXT PRIMARY KEY,
          parent_run_id TEXT,
          parent_env TEXT,
          parent_token TEXT,
          root_run_id TEXT,
          sealed INTEGER NOT NULL DEFAULT 0,
          total INTEGER,
          appended INTEGER NOT NULL DEFAULT 0,
          created INTEGER NOT NULL DEFAULT 0,
          settled INTEGER NOT NULL DEFAULT 0,
          succeeded INTEGER NOT NULL DEFAULT 0,
          failed INTEGER NOT NULL DEFAULT 0,
          canceled INTEGER NOT NULL DEFAULT 0,
          canceling INTEGER NOT NULL DEFAULT 0,
          notified INTEGER NOT NULL DEFAULT 0,
          notify_attempts INTEGER NOT NULL DEFAULT 0,
          cancel_sweeps INTEGER NOT NULL DEFAULT 0,
          created_at INTEGER NOT NULL,
          updated_at INTEGER NOT NULL,
          settled_at INTEGER
        )`);
      // 2. One row per member, keyed by its position in the batch. The ordinal
      //    is the primary key, so an append that is retried after a Durable
      //    Object reset writes the same rows again instead of duplicating
      //    them. A member payload is bounded like a trigger payload, because
      //    the child run stores it as its own.
      sql.exec(`
        CREATE TABLE IF NOT EXISTS batch_member (
          ordinal INTEGER PRIMARY KEY,
          task_id TEXT NOT NULL,
          payload TEXT NOT NULL,
          options TEXT,
          state TEXT NOT NULL,
          run_id TEXT,
          ok INTEGER,
          output TEXT,
          error TEXT,
          created_at INTEGER NOT NULL,
          updated_at INTEGER NOT NULL
        )`);
      // 3. The create loop marches through pending members in ordinal order,
      //    and a settling child is found by its run id, so both reads hit an
      //    index instead of scanning a table that has no size limit.
      sql.exec(`CREATE INDEX IF NOT EXISTS batch_member_state ON batch_member (state, ordinal)`);
      sql.exec(`CREATE INDEX IF NOT EXISTS batch_member_run ON batch_member (run_id)`);
      // 4. A member of a batch object settles against that object rather than
      //    against the run that made the call: one counter bump per child
      //    instead of one parent replay per child. The flag travels down on
      //    the queue item the way parentage and the batch id do, because the
      //    child cannot ask the call what kind of batch it belonged to. Items
      //    written before v15 keep NULL and settle against their parent, which
      //    is what every batch before this version did.
      sql.exec(`ALTER TABLE queue_item ADD COLUMN batch_settle INTEGER`);
    },
  },
  {
    to: 16,
    describe: "bulk actions, their members, and the bulk directory",
    up: (sql) => {
      // 1. One row per bulk action, on the one object with the `bulk` role. A
      //    selection action arrives with its members and opens in `acting`; a
      //    filter action stores the filter, resolves its members from the
      //    index, and stops at `awaiting-confirmation` holding the matched
      //    total until a human confirms it. The resolve cursor is where the
      //    next tick picks up: a bucket, a shard inside it, and the last run id
      //    read from that target. The acting phase needs no cursor of its own,
      //    because a member's state is one, and the drain always takes the
      //    lowest ordinal that is still `pending`.
      sql.exec(`
        CREATE TABLE IF NOT EXISTS bulk_meta (
          bulk_id TEXT PRIMARY KEY,
          kind TEXT NOT NULL,
          name TEXT,
          source TEXT NOT NULL,
          filter TEXT,
          status TEXT NOT NULL,
          matched INTEGER NOT NULL DEFAULT 0,
          done INTEGER NOT NULL DEFAULT 0,
          skipped INTEGER NOT NULL DEFAULT 0,
          failed INTEGER NOT NULL DEFAULT 0,
          resolve_since INTEGER,
          resolve_until INTEGER,
          resolve_bucket INTEGER,
          resolve_shard INTEGER,
          resolve_cursor TEXT,
          aborting INTEGER NOT NULL DEFAULT 0,
          created_at INTEGER NOT NULL,
          updated_at INTEGER NOT NULL,
          finished_at INTEGER
        )`);
      // 2. One row per target, keyed by its position in the action. Ordinals
      //    are assigned as targets arrive and never move, so a page read once
      //    reads the same members forever and a drain resumed after a reset
      //    picks up where it stopped.
      sql.exec(`
        CREATE TABLE IF NOT EXISTS bulk_member (
          ordinal INTEGER PRIMARY KEY,
          run_id TEXT NOT NULL,
          task_id TEXT,
          state TEXT NOT NULL,
          outcome TEXT,
          reason TEXT,
          error TEXT,
          created_run_id TEXT,
          updated_at INTEGER NOT NULL
        )`);
      // 3. A run belongs to an action once. The unique index is what
      //    deduplicates a selection that names the same id twice and a resolve
      //    that meets the same run in two index buckets, so `matched` counts
      //    distinct runs and the same run is never acted on twice.
      sql.exec(`CREATE UNIQUE INDEX IF NOT EXISTS bulk_member_run ON bulk_member (run_id)`);
      // 4. The drain reads the lowest pending ordinals on every tick, so that
      //    read hits an index rather than scanning a table with no size limit.
      sql.exec(`CREATE INDEX IF NOT EXISTS bulk_member_state ON bulk_member (state, ordinal)`);
      // 5. One row per action in the environment, on the one object with the
      //    `bulkdir` role. Written best effort off the acting path, the way the
      //    waitpoint directory is: a directory that is down costs a listing row
      //    and never an outcome. Listings never touch member data, so a
      //    listing costs one read of this table whatever the actions hold.
      sql.exec(`
        CREATE TABLE IF NOT EXISTS bulk_directory (
          bulk_id TEXT PRIMARY KEY,
          kind TEXT NOT NULL,
          name TEXT,
          status TEXT NOT NULL,
          matched INTEGER NOT NULL DEFAULT 0,
          done INTEGER NOT NULL DEFAULT 0,
          skipped INTEGER NOT NULL DEFAULT 0,
          failed INTEGER NOT NULL DEFAULT 0,
          created_at INTEGER NOT NULL,
          updated_at INTEGER NOT NULL
        )`);
      // 6. Listings come back newest first and the row cap drops the oldest,
      //    so both orderings read this index instead of sorting the table.
      sql.exec(
        `CREATE INDEX IF NOT EXISTS bulk_directory_created ON bulk_directory (created_at)`
      );
    },
  },
  {
    to: 17,
    describe: "the batch directory",
    up: (sql) => {
      // 1. One row per batch in the environment, on the one object with the
      //    `batchdir` role. It mirrors `bulk_directory`: written best effort off
      //    the correctness path, so a directory that is down costs a listing row
      //    and never a member run. Listings never touch member data, so listing
      //    a thousand batches costs one read of this table whatever the batches
      //    hold.
      //
      //    The row outlives the batch object. A settled batch is pruned on the
      //    `retention.completedRuns` period the way a terminal run is, and this
      //    row is the audit trail it leaves: `status`, the counters, and the
      //    stamps stay readable after the members are gone.
      sql.exec(`
        CREATE TABLE IF NOT EXISTS batch_directory (
          batch_id TEXT PRIMARY KEY,
          parent_run_id TEXT,
          status TEXT NOT NULL,
          total INTEGER NOT NULL DEFAULT 0,
          created INTEGER NOT NULL DEFAULT 0,
          settled INTEGER NOT NULL DEFAULT 0,
          succeeded INTEGER NOT NULL DEFAULT 0,
          failed INTEGER NOT NULL DEFAULT 0,
          canceled INTEGER NOT NULL DEFAULT 0,
          tasks TEXT,
          more_tasks INTEGER NOT NULL DEFAULT 0,
          created_at INTEGER NOT NULL,
          updated_at INTEGER NOT NULL,
          settled_at INTEGER
        )`);
      // 2. Listings come back newest first and the row cap drops the oldest, so
      //    both orderings read this index instead of sorting the table.
      sql.exec(
        `CREATE INDEX IF NOT EXISTS batch_directory_created ON batch_directory (created_at)`
      );
    },
  },
  {
    to: 18,
    describe: "per-member batch create attempts",
    up: (sql) => {
      // A member's enqueue can fail with the enqueue having landed: the call is
      // idempotent per run id, so the drain retries it rather than declaring
      // the member dead on the first throw. That retry needs a budget, and the
      // budget has to survive an object reset the way the member row does, so
      // it lives on the member instead of in memory. Rows written before v18
      // start at zero, which is what a member that has never been tried holds.
      sql.exec(`ALTER TABLE batch_member ADD COLUMN create_attempts INTEGER NOT NULL DEFAULT 0`);
    },
  },
  {
    to: 19,
    describe: "parked resume times and the batch reconcile cursor",
    up: (sql) => {
      // 1. When a run suspends on a timed wait, it parks its queue item and
      //    relies on its own alarm to come back. Every other state on the item
      //    has a sweep behind it: `pending` has admission, `executing` has the
      //    lease watchdog. `parked` had nothing, so an alarm lost to a local
      //    restart or a platform hiccup stranded the run with no second path.
      //    Recording the moment the run expects to resume is what makes the
      //    queue able to notice, the way `next_tick` is what lets the alert hub
      //    notice a schedule that missed its own tick.
      //
      //    A wait with no deadline (a token with no timeout) records NULL and
      //    stays out of the sweep on purpose: nothing is overdue about it, and
      //    its recovery is the completion delivery path, not a timer. Items
      //    written before v19 keep NULL too, which puts an already parked run
      //    in the same position it was in before the column existed.
      sql.exec(`ALTER TABLE queue_item ADD COLUMN resume_at INTEGER`);
      // 2. The sweep asks for parked items that are past due, and it runs on
      //    every dispatch. Without an index that is a full scan of a table with
      //    no size limit, so a queue holding thousands of legitimately parked
      //    runs would pay for all of them on every tick. With it, a dispatch
      //    that finds nothing overdue reads the front of the index and stops.
      //    This is the first index on `queue_item`; the state-only reads that
      //    predate it are unchanged, though they can use it as a prefix.
      sql.exec(`CREATE INDEX IF NOT EXISTS queue_item_parked ON queue_item (state, resume_at)`);
      // 3. A sealed batch whose members are all created arms no alarm today: it
      //    waits to be told, once per child, that a child finished. If those
      //    notifications die, the batch and the parent waiting on it stop
      //    forever with the work already done. The reconcile pass fixes that by
      //    asking the member runs directly, and it needs two pieces of state
      //    that outlive an object reset the way `create_attempts` does.
      //
      //    `reconcile_attempts` is the backoff position, so a batch that keeps
      //    finding nothing slows from seconds to minutes instead of polling its
      //    members forever. It resets whenever a pass settles something, which
      //    is also what gives the parent notify a fresh budget.
      sql.exec(`ALTER TABLE batch_meta ADD COLUMN reconcile_attempts INTEGER NOT NULL DEFAULT 0`);
      //    `reconcile_cursor` is the ordinal the next pass starts from. A pass
      //    reads a bounded slice, so a batch with more outstanding members than
      //    one slice holds would otherwise re-read the same head forever and
      //    never reach the rest. The cursor wraps to zero at the end of a
      //    sweep. Rows written before v19 start at zero, which is the start.
      sql.exec(`ALTER TABLE batch_meta ADD COLUMN reconcile_cursor INTEGER NOT NULL DEFAULT 0`);
    },
  },
];

export function bootstrapMeta(sql: SqlStorage): FormatMeta {
  sql.exec(`CREATE TABLE IF NOT EXISTS _rm_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)`);
  return {
    getFormatVersion() {
      const v = metaGet(sql, "format_version");
      return v === undefined ? null : Number(v);
    },
    setFormatVersion(version: number) {
      metaSet(sql, "format_version", String(version));
    },
  };
}

export function metaGet(sql: SqlStorage, key: string): string | undefined {
  const rows = sql.exec(`SELECT value FROM _rm_meta WHERE key = ?`, key).toArray();
  return rows.length ? String(rows[0]!.value) : undefined;
}

export function metaSet(sql: SqlStorage, key: string, value: string): void {
  sql.exec(
    `INSERT INTO _rm_meta (key, value) VALUES (?, ?)
     ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
    key,
    value
  );
}

/** MemoStore over the DO's synchronous SQLite. */
export class SqliteMemoStore implements MemoStore {
  constructor(private sql: SqlStorage) {}

  all(): MemoEntry[] {
    return this.sql
      .exec(`SELECT * FROM memo ORDER BY seq`)
      .toArray()
      .map((row) => rowToEntry(row as Record<string, unknown>));
  }

  put(e: MemoEntry): void {
    this.sql.exec(
      `INSERT INTO memo (key, id, kind, seq, status, attempts, result, error, resume_at, token_id, aborted, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(key) DO UPDATE SET
         status = excluded.status,
         attempts = excluded.attempts,
         result = excluded.result,
         error = excluded.error,
         resume_at = excluded.resume_at,
         aborted = excluded.aborted`,
      e.key,
      e.id,
      e.kind,
      e.seq,
      e.status,
      e.attempts,
      e.result ?? null,
      e.error ? JSON.stringify(e.error) : null,
      e.resumeAt ?? null,
      e.tokenId ?? null,
      e.aborted ? 1 : 0,
      e.createdAt
    );
  }
}

function rowToEntry(row: Record<string, unknown>): MemoEntry {
  return {
    key: String(row.key),
    id: String(row.id),
    kind: row.kind as MemoEntry["kind"],
    seq: Number(row.seq),
    status: row.status as MemoEntry["status"],
    attempts: Number(row.attempts),
    result: row.result === null ? undefined : String(row.result),
    error: row.error === null ? undefined : (JSON.parse(String(row.error)) as SerializedError),
    resumeAt: row.resume_at === null ? undefined : Number(row.resume_at),
    tokenId: row.token_id === null ? undefined : String(row.token_id),
    aborted: !!row.aborted,
    createdAt: Number(row.created_at),
  };
}
