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
 * anything could start. Now "is anything due" and the next wake are a seek
 * each on `queue_item_due`, and a dispatch with nothing due reads no lane at
 * all. When something is due, admission still visits every lane that holds a
 * waiting item to find its due head, about four rows per lane (two for the
 * step to the next lane key, two for the head), whether or not the lane has
 * room: a shard with 20,000 keys reads about 80,000 rows per dispatch here. Leaving full lanes out before the walk needs a per-lane record of
 * executing counts and heads, which this layout does not have. Past that, a
 * lane with room reads at most as many items as it has room for, and a spent
 * rate budget reads only the items that need no token. The reads go through
 * three partial indexes built in storage v26, `queue_item_due`,
 * `queue_item_lane` and `queue_item_resumable`.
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
 * this shape), so it reads an entry per lane, not one per item.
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
 * The lanes holding due items, each with the position of its oldest due
 * item, which is the order admission visits them in. With `resumableOnly`
 * only items that spend no rate token count.
 */
function dueLaneHeads(sql: SqlStorage, now: number, resumableOnly: boolean): Array<{ lane: Lane; head: Position }> {
  const [index, waiting] = resumableOnly ? RESUMABLE_ITEMS : PENDING_ITEMS;
  return sql
    .exec(
      `${laneWalk(index, waiting)}
       SELECT lanes.k AS k, q.score AS score, q.dispatch_ack AS ack, q.leased_at AS leased, q.rowid AS rid
         FROM lanes JOIN queue_item AS q ON q.rowid =
           (SELECT rowid FROM queue_item INDEXED BY ${index}
              WHERE ${waiting} AND concurrency_key IS lanes.k AND score <= ?
              ORDER BY ${ADMISSION_ORDER} LIMIT 1)`,
      now
    )
    .toArray()
    .map((r) => ({ lane: laneOf(r.k), head: position(r) }));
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
 * admitted. `executing` holds each lane's executing count, `limit` the
 * per-lane concurrency, and `budget` the rate tokens left in the window
 * (`Infinity` without a rate limit). `fresh` says which admitted items spend
 * a token.
 *
 * A lane already at its limit admits nothing in any round, so it is left out
 * once its head is read and none of its other items are; a lane with room admits at most that many
 * items, so its walk reads no further. With no token left only items
 * dispatched before can go, so lanes are found, ordered and walked on the
 * resumable items alone, which is what reading every due item and dropping the
 * fresh ones produced.
 */
export function admitDue(
  sql: SqlStorage,
  now: number,
  args: { limit: number; budget: number; executing: Map<Lane, number> }
): Array<{ runId: RunId; fresh: boolean }> {
  const { limit, budget } = args;
  // Nothing due, nothing to walk: a backlog that is all in the future costs
  // one seek here rather than a step per lane.
  if (!anyDue(sql, now)) return [];
  const executing = new Map(args.executing);
  const lanes = dueLaneHeads(sql, now, budget === 0)
    .filter((head) => (executing.get(head.lane) ?? 0) < limit)
    .sort((a, b) => compare(a.head, b.head))
    .map(
      (head) =>
        new DueLane(sql, now, head.lane, limit - (executing.get(head.lane) ?? 0), budget === 0)
    );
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

/**
 * Waiting items, counted through the lane index rather than the table. Stops
 * at `cap` when one is given, for a caller that only needs to know whether
 * depth reaches a threshold.
 */
export function countWaiting(sql: SqlStorage, cap?: number): number {
  const [index, waiting] = PENDING_ITEMS;
  const statement =
    cap === undefined
      ? `SELECT COUNT(*) AS n FROM queue_item INDEXED BY ${index} WHERE ${waiting}`
      : `SELECT COUNT(*) AS n FROM
           (SELECT 1 FROM queue_item INDEXED BY ${index} WHERE ${waiting} LIMIT ?)`;
  const row = (cap === undefined ? sql.exec(statement) : sql.exec(statement, cap)).toArray()[0]!;
  return Number(row.n);
}
