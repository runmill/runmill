/**
 * Queue admission reads: which waiting items a queue shard admits on one
 * dispatch, and when it next has to look.
 *
 * The rules are the queue's, unchanged: every lane holds up to the queue's
 * concurrency limit; admission gives every lane one item per round, so a deep
 * backlog in one lane cannot starve another; lanes are visited in order of
 * their oldest due item and items inside a lane in score order; and with a
 * rate limit, a fresh item needs a token from the queue-wide window while an
 * item whose run has run a pass does not, so fresh items past the budget are
 * passed over for the rest of the round.
 *
 * What changed is what the rules cost. Admission used to read every due item
 * on every dispatch and the next wake every waiting item, so a queue with a
 * backlog paid for all of it on each enqueue and each finish, whether or not
 * anything could start. "Is anything due" and the next wake are a seek each on
 * `queue_item_due`, and a dispatch with nothing due reads no lane at all.
 *
 * When something is due, admission reads the lanes that can take something,
 * not every lane with a waiting item. Each lane that holds an executing or a
 * waiting item has a record in `queue_lane` (storage v29): its executing
 * count and the lowest score among its waiting items, and among the ones that
 * spend no rate token. Triggers on `queue_item` keep it in step inside the
 * statement that changes an item. The records are indexed by executing count
 * and then head, so for each executing count below the limit the lanes with a
 * due item are one range: lanes at their limit are never read, however many
 * there are, and the limit is not stored, so changing it needs nothing
 * rebuilt. The cost of finding the lanes is two rows per distinct executing
 * count below the limit, plus a row per lane found; every lane found admits
 * an item unless the rate budget runs out first, and with a rate budget only
 * the lanes that can still be reached before it runs out are read (see
 * `admitDue`). Past that, a lane with room reads at most as many items as it
 * has room for, and a spent rate budget reads only the items that need no
 * token. The item reads go through three partial indexes built in storage
 * v26, `queue_item_due`, `queue_item_lane` and `queue_item_resumable`.
 *
 * Equal scores are ordered the way the old read ordered them: it went through
 * `queue_item_unacked (state, dispatch_ack, leased_at)` and sorted by score
 * with a stable sort, so among equal scores a never-dispatched item came
 * first, then earlier leases, then earlier rows. The lane indexes carry those
 * columns after `score`, and every read here orders by `ADMISSION_ORDER`.
 */
import type { RunId } from "../id";

/**
 * Concurrency lane of a queue item. Every distinct concurrency key is its own
 * lane with the queue's full concurrency budget, and `undefined` is the lane
 * shared by runs triggered without a key.
 */
export type Lane = string | undefined;

/** Read a stored concurrency key, mapping SQL NULL to the default lane. */
export function laneOf(value: unknown): Lane {
  return value === null || value === undefined ? undefined : String(value);
}

/**
 * Waiting items as admission reads them: the partial index that holds them
 * and the predicate that index is built on, repeated word for word so SQLite
 * can prove the index covers the query. `PENDING_ITEMS` is every item waiting
 * for a slot; `RESUMABLE_ITEMS` the ones whose run has run a pass and spend no
 * rate token (fresh items are the rest).
 */
export const PENDING_ITEMS = ["queue_item_lane", "state = 'pending'"] as const;
/** Every waiting item by score alone, for the questions that span lanes. */
const DUE_ITEMS = ["queue_item_due", "state = 'pending'"] as const;
const RESUMABLE_ITEMS = [
  "queue_item_resumable",
  "state = 'pending' AND started = 1 AND metered IS NULL",
] as const;

/** Admission order inside a lane. See the module comment for the tie-break. */
const ADMISSION_ORDER = "score, dispatch_ack, leased_at, rowid";

/**
 * A `lanes(k)` table of every lane holding waiting items, the default lane
 * (NULL) first and the keyed lanes in key order. It steps the lane index one
 * key at a time (a loose index scan, which SQLite does not do on its own for
 * this shape), so it reads an entry per lane, not one per item. Only the lane
 * record check uses it now.
 */
function laneWalk(index: string, waiting: string): string {
  return `WITH RECURSIVE keyed(k) AS (
      SELECT (SELECT concurrency_key FROM queue_item INDEXED BY ${index}
                WHERE ${waiting} AND concurrency_key IS NOT NULL
                ORDER BY concurrency_key LIMIT 1)
      UNION ALL
      SELECT (SELECT concurrency_key FROM queue_item INDEXED BY ${index}
                WHERE ${waiting} AND concurrency_key > keyed.k
                ORDER BY concurrency_key LIMIT 1)
        FROM keyed WHERE keyed.k IS NOT NULL
    ),
    lanes(k) AS (SELECT NULL UNION ALL SELECT k FROM keyed WHERE k IS NOT NULL)`;
}

/**
 * The key of a lane's record in `queue_lane`: the concurrency key behind a
 * one-character prefix, and the empty string for the default lane, because a
 * primary key cannot be NULL. The triggers of storage v29 spell the same.
 */
export function laneKey(lane: Lane): string {
  return lane === undefined ? "" : `.${lane}`;
}

function laneOfKey(key: unknown): Lane {
  const k = String(key);
  return k === "" ? undefined : k.slice(1);
}

/** Executing items in one lane, from its record: one row. */
export function laneExecuting(sql: SqlStorage, lane: Lane): number {
  const row = sql.exec(`SELECT executing FROM queue_lane WHERE lane = ?`, laneKey(lane)).toArray()[0];
  return row === undefined ? 0 : Number(row.executing);
}

/** The lane record index and head column for all waiting items, or the resumable ones. */
const LANE_HEADS = {
  all: ["queue_lane_due", "head"],
  resumable: ["queue_lane_resumable", "rhead"],
} as const;

interface RoomyLane {
  lane: Lane;
  executing: number;
}

/**
 * Lanes with fewer than `limit` executing and a due waiting item (a due
 * resumable one with `resumable`), from their records.
 *
 * The index orders records by executing count and then head, so the read
 * steps through the executing counts present below the limit, two rows each,
 * and takes each count's due lanes as one range. With `first`, each range
 * stops after that many lanes and the ones tied on head with the last, which
 * holds every lane among the first `first` in admission order: a lane has no
 * more lanes before it overall than inside its own executing count.
 */
function roomyLanes(
  sql: SqlStorage,
  now: number,
  limit: number,
  resumable: boolean,
  first?: number
): RoomyLane[] {
  const [index, head] = resumable ? LANE_HEADS.resumable : LANE_HEADS.all;
  const counts = sql
    .exec(
      `WITH RECURSIVE part(e) AS (
         SELECT (SELECT executing FROM queue_lane INDEXED BY ${index}
                   WHERE ${head} IS NOT NULL AND executing < ?1 ORDER BY executing LIMIT 1)
         UNION ALL
         SELECT (SELECT executing FROM queue_lane INDEXED BY ${index}
                   WHERE ${head} IS NOT NULL AND executing > part.e AND executing < ?1
                   ORDER BY executing LIMIT 1)
           FROM part WHERE part.e IS NOT NULL
       )
       SELECT e FROM part WHERE e IS NOT NULL`,
      limit
    )
    .toArray()
    .map((r) => Number(r.e));
  const out: RoomyLane[] = [];
  const range = `SELECT lane, ${head} AS h FROM queue_lane INDEXED BY ${index}
                  WHERE ${head} IS NOT NULL AND executing = ?`;
  for (const executing of counts) {
    let rows =
      first === undefined
        ? sql.exec(`${range} AND ${head} <= ?`, executing, now).toArray()
        : sql.exec(`${range} AND ${head} <= ? ORDER BY ${head} LIMIT ?`, executing, now, first).toArray();
    if (first !== undefined && rows.length === first && first > 0) {
      const last = rows[rows.length - 1]!;
      const seen = new Set(rows.map((r) => String(r.lane)));
      const ties = sql.exec(`${range} AND ${head} = ?`, executing, last.h).toArray();
      rows = rows.concat(ties.filter((r) => !seen.has(String(r.lane))));
    }
    for (const r of rows) out.push({ lane: laneOfKey(r.lane), executing });
  }
  return out;
}

/**
 * The due head of one lane, the item admission would take from it first, or
 * undefined when it has none. A seek on the lane's index.
 */
function dueHead(sql: SqlStorage, now: number, lane: Lane, resumableOnly: boolean): Position | undefined {
  const [index, waiting] = resumableOnly ? RESUMABLE_ITEMS : PENDING_ITEMS;
  const row = sql
    .exec(
      `SELECT rowid AS rid, score, dispatch_ack AS ack, leased_at AS leased
         FROM queue_item INDEXED BY ${index}
        WHERE ${waiting} AND concurrency_key IS ? AND score <= ?
        ORDER BY ${ADMISSION_ORDER} LIMIT 1`,
      lane ?? null,
      now
    )
    .toArray()[0];
  return row === undefined ? undefined : position(row);
}

/** Where an item sits in admission order. */
interface Position {
  score: number;
  ack: number;
  /** Lease time; `-Infinity` for none, which sorts first as SQLite's NULL does. */
  leased: number;
  rid: number;
}

function position(r: Record<string, SqlStorageValue>): Position {
  return {
    score: Number(r.score),
    ack: Number(r.ack),
    leased: r.leased === null ? Number.NEGATIVE_INFINITY : Number(r.leased),
    rid: Number(r.rid),
  };
}

function compare(a: Position, b: Position): number {
  return a.score - b.score || a.ack - b.ack || cmp(a.leased, b.leased) || a.rid - b.rid;
}

const cmp = (a: number, b: number) => (a < b ? -1 : a > b ? 1 : 0);

interface DueItem extends Position {
  runId: RunId;
  fresh: boolean;
}

/**
 * One lane's due items in score order, read only as far as admission gets.
 * The lane can take `room` items at most, so that is all one read asks for.
 *
 * Once the rate budget is spent, fresh items are passed over for the rest of
 * the round and only resumable items can go. The walk then continues on the
 * resumable index from the last item it took: every item before that one was
 * taken, so nothing is skipped and nothing fresh is read just to be passed
 * over.
 */
class DueLane {
  #items: DueItem[] | undefined;
  #at = 0;
  #taken = 0;
  #last: DueItem | undefined;
  #resumable: boolean;

  constructor(
    private readonly sql: SqlStorage,
    private readonly now: number,
    readonly lane: Lane,
    private readonly room: number,
    resumable: boolean
  ) {
    this.#resumable = resumable;
  }

  peek(): DueItem | undefined {
    this.#items ??= this.#read();
    return this.#items[this.#at];
  }

  take(): void {
    this.#last = this.#items![this.#at];
    this.#at++;
    this.#taken++;
  }

  resumableOnly(): void {
    if (this.#resumable) return;
    this.#resumable = true;
    if (this.#items === undefined) return;
    this.#items = this.#read(this.#last);
    this.#at = 0;
  }

  #read(after?: DueItem): DueItem[] {
    const want = this.room - this.#taken;
    if (want <= 0) return [];
    const [index, waiting] = this.#resumable ? RESUMABLE_ITEMS : PENDING_ITEMS;
    // Resumable items at or before `after` are among the ones taken, so
    // asking for that many more is enough to find `want` after it.
    const rows = this.sql
      .exec(
        `SELECT rowid AS rid, run_id, score, dispatch_ack AS ack, leased_at AS leased, started, metered
           FROM queue_item INDEXED BY ${index}
           WHERE ${waiting} AND concurrency_key IS ? AND score <= ?${after ? " AND score >= ?" : ""}
           ORDER BY ${ADMISSION_ORDER} LIMIT ?`,
        ...(after
          ? [this.lane ?? null, this.now, after.score, want + this.#taken]
          : [this.lane ?? null, this.now, want])
      )
      .toArray()
      .map((r) => ({
        ...position(r),
        runId: String(r.run_id) as RunId,
        fresh: !Number(r.started) || Number(r.metered) === 1,
      }));
    const later = after ? rows.filter((r) => compare(r, after) > 0) : rows;
    return later.slice(0, want);
  }
}

/**
 * Pick the due waiting items that may start now, in the order they are
 * admitted. `limit` is the per-lane concurrency and `budget` the rate tokens
 * left in the window (`Infinity` without a rate limit). Each lane's executing
 * count comes from its record. `fresh` says which admitted items spend a
 * token.
 *
 * Only lanes with room and a due item are read; a lane at its limit admits
 * nothing in any round, so leaving it out changes nothing. A lane with room
 * admits at most that many items, so its walk reads no further. With no
 * token left only items dispatched before can go, so lanes are found, ordered
 * and walked on the resumable items alone, which is what reading every due
 * item and dropping the fresh ones produced.
 *
 * With some tokens left, every lane with a due resumable item admits
 * something, and so does every lane that is reached while a token remains.
 * Lanes are reached in admission order and each one reached spends at most
 * one token in the first round, so once `budget` lanes holding only fresh
 * items have been reached the budget is gone; a lane with only fresh items
 * past that point admits nothing in any round. So the lanes read are the ones
 * with a due resumable item and the first `budget` plus that many lanes in
 * admission order, and leaving the rest out admits the same items in the same
 * order.
 */
export function admitDue(
  sql: SqlStorage,
  now: number,
  args: { limit: number; budget: number }
): Array<{ runId: RunId; fresh: boolean }> {
  const { limit, budget } = args;
  // Nothing due, nothing to read: a backlog that is all in the future costs
  // one seek here.
  if (!anyDue(sql, now)) return [];
  let found: RoomyLane[];
  if (budget === 0) found = roomyLanes(sql, now, limit, true);
  else if (budget === Number.POSITIVE_INFINITY) found = roomyLanes(sql, now, limit, false);
  else {
    const resumable = roomyLanes(sql, now, limit, true);
    const keys = new Set(resumable.map((l) => laneKey(l.lane)));
    found = resumable.concat(
      roomyLanes(sql, now, limit, false, budget + resumable.length).filter((l) => !keys.has(laneKey(l.lane)))
    );
  }
  const executing = new Map<Lane, number>();
  const lanes = found
    .map((l) => ({ ...l, head: dueHead(sql, now, l.lane, budget === 0) }))
    .filter((l): l is RoomyLane & { head: Position } => l.head !== undefined)
    .sort((a, b) => compare(a.head, b.head))
    .map((l) => {
      executing.set(l.lane, l.executing);
      return new DueLane(sql, now, l.lane, limit - l.executing, budget === 0);
    });
  const admitted: Array<{ runId: RunId; fresh: boolean }> = [];
  let spent = 0;
  for (;;) {
    let progressed = false;
    for (const lane of lanes) {
      // An item whose run has run a pass, such as a run that resumed into a
      // full lane, repeats work that was admitted once and spends no token.
      // Fresh items past the budget wait for the window; the budget cannot
      // grow inside one round, so they are passed over for good, and the
      // lane's walk goes on through its resumable items.
      if (spent >= budget) lane.resumableOnly();
      const item = lane.peek();
      if (item === undefined) continue;
      const running = executing.get(lane.lane) ?? 0;
      if (running >= limit) continue;
      admitted.push({ runId: item.runId, fresh: item.fresh });
      if (item.fresh) spent++;
      lane.take();
      executing.set(lane.lane, running + 1);
      progressed = true;
    }
    if (!progressed) return admitted;
  }
}

/**
 * The earliest score among waiting items that are not yet due, which is when
 * the queue next has to look, and whether any waiting item is due. Two seeks
 * on `queue_item_due`, whatever the backlog and however many lanes hold it.
 */
export function waitingWake(
  sql: SqlStorage,
  now: number
): { nextScore: number | undefined; anyDue: boolean } {
  const [index, waiting] = DUE_ITEMS;
  const row = sql
    .exec(
      `SELECT
         (SELECT MIN(score) FROM queue_item INDEXED BY ${index} WHERE ${waiting} AND score > ?) AS next,
         EXISTS (SELECT 1 FROM queue_item INDEXED BY ${index} WHERE ${waiting} AND score <= ?) AS due`,
      now,
      now
    )
    .toArray()[0];
  return {
    nextScore: row === undefined || row.next === null ? undefined : Number(row.next),
    anyDue: row !== undefined && Number(row.due) === 1,
  };
}

/** Whether any waiting item is due: one seek on `queue_item_due`. */
function anyDue(sql: SqlStorage, now: number): boolean {
  const [index, waiting] = DUE_ITEMS;
  return (
    sql
      .exec(`SELECT 1 FROM queue_item INDEXED BY ${index} WHERE ${waiting} AND score <= ? LIMIT 1`, now)
      .toArray().length > 0
  );
}

/** Waiting items, counted through the lane index rather than the table. */
export function countWaiting(sql: SqlStorage): number {
  const [index, waiting] = PENDING_ITEMS;
  const row = sql.exec(`SELECT COUNT(*) AS n FROM queue_item INDEXED BY ${index} WHERE ${waiting}`).toArray()[0]!;
  return Number(row.n);
}

/** One lane's record as `queue_lane` holds it. */
export interface LaneRecord {
  executing: number;
  head: number | null;
  rhead: number | null;
}

/**
 * Every lane's record as `queue_item` says it should be, keyed by record key.
 * Executing counts are one read of the executing items, and the heads a step
 * per lane through `queue_item_lane` and `queue_item_resumable` rather than a
 * read of every waiting item.
 */
function expectedLanes(exec: Exec): Map<string, LaneRecord> {
  const out = new Map<string, LaneRecord>();
  const at = (lane: Lane) => {
    const key = laneKey(lane);
    let r = out.get(key);
    if (!r) out.set(key, (r = { executing: 0, head: null, rhead: null }));
    return r;
  };
  for (const r of exec(
    `SELECT concurrency_key AS k, COUNT(*) AS n FROM queue_item WHERE state = 'executing' GROUP BY concurrency_key`
  )) {
    at(laneOf(r.k)).executing = Number(r.n);
  }
  for (const [items, field] of [
    [PENDING_ITEMS, "head"],
    [RESUMABLE_ITEMS, "rhead"],
  ] as const) {
    const [index, waiting] = items;
    for (const r of exec(
      `${laneWalk(index, waiting)}
       SELECT k, (SELECT MIN(score) FROM queue_item INDEXED BY ${index}
                    WHERE ${waiting} AND concurrency_key IS lanes.k) AS h
         FROM lanes`
    )) {
      if (r.h !== null) at(laneOf(r.k))[field] = Number(r.h);
    }
  }
  return out;
}

/**
 * Check every lane record against `queue_item` and rewrite the ones that
 * disagree, returning the lanes it corrected. The triggers keep the records
 * in step, so this finds nothing unless something wrote around them; it is
 * there so that a record which does drift is put right within one check
 * rather than starving its lane (a count too high) or running it over its
 * limit (too low) for good.
 *
 * It reads every executing item, about four rows per lane with a waiting
 * item, and every record, which is what one dispatch used to read before
 * the records existed, so the queue runs it on a slow pace (see
 * `LANE_CHECK_MS`). It writes only the records it corrects.
 */
export function repairLanes(sql: SqlStorage): {
  fixed: Array<{ lane: Lane; was?: LaneRecord; now?: LaneRecord }>;
  rowsRead: number;
} {
  let rowsRead = 0;
  const exec: Exec = (query, ...bindings) => {
    const cursor = sql.exec(query, ...bindings);
    const rows = cursor.toArray();
    rowsRead += cursor.rowsRead;
    return rows;
  };
  const want = expectedLanes(exec);
  const fixed: Array<{ lane: Lane; was?: LaneRecord; now?: LaneRecord }> = [];
  const same = (a: LaneRecord, b: LaneRecord) =>
    a.executing === b.executing && a.head === b.head && a.rhead === b.rhead;
  for (const r of exec(`SELECT lane, executing, head, rhead FROM queue_lane`)) {
    const key = String(r.lane);
    const held: LaneRecord = {
      executing: Number(r.executing),
      head: r.head === null ? null : Number(r.head),
      rhead: r.rhead === null ? null : Number(r.rhead),
    };
    const expected = want.get(key);
    want.delete(key);
    if (expected !== undefined && same(held, expected)) continue;
    if (expected === undefined) {
      sql.exec(`DELETE FROM queue_lane WHERE lane = ?`, key);
    } else {
      sql.exec(
        `UPDATE queue_lane SET executing = ?, head = ?, rhead = ? WHERE lane = ?`,
        expected.executing,
        expected.head,
        expected.rhead,
        key
      );
    }
    fixed.push({ lane: laneOfKey(key), was: held, now: expected });
  }
  for (const [key, expected] of want) {
    sql.exec(
      `INSERT INTO queue_lane (lane, executing, head, rhead) VALUES (?, ?, ?, ?)`,
      key,
      expected.executing,
      expected.head,
      expected.rhead
    );
    fixed.push({ lane: laneOfKey(key), now: expected });
  }
  return { fixed, rowsRead };
}

type Exec = (query: string, ...bindings: unknown[]) => Array<Record<string, SqlStorageValue>>;
