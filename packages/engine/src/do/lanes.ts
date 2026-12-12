/**
 * The lane records of a queue shard (storage v30): the triggers that keep
 * `queue_lane` in step with `queue_item`. A module of their own because
 * both the ladder (`schema.ts`, rung 30) and the lean layout (`layout.ts`)
 * create them, and the layout must not import the ladder: rungs import
 * `ifTable` from the layout.
 */

/** The lane record key of a concurrency key column or value. See v30. */
export const LANE_OF = (col: string) => `(CASE WHEN ${col} IS NULL THEN '' ELSE '.' || ${col} END)`;

/** An item waiting that spends no rate token; `queue_item_resumable`'s predicate. */
export const RESUMABLE = (row: string) =>
  `${row}state = 'pending' AND ${row}started = 1 AND ${row}metered IS NULL`;

/** The lowest score among a lane's waiting items, resumable ones only when asked. */
const HEAD_OF = (key: string, resumable: boolean) =>
  `(SELECT MIN(score) FROM queue_item WHERE ${resumable ? RESUMABLE("") : "state = 'pending'"}
      AND concurrency_key IS ${key})`;

/**
 * Bring one lane's record in line after an item of it changed: add `delta` to
 * its executing count, and read again whichever head the change can have
 * moved (`head` when a waiting item came or went, `rhead` when a resumable
 * one did), each a seek on `queue_item_lane` or `queue_item_resumable`. A
 * record left with nothing executing and nothing waiting is deleted rather
 * than written first, and one whose values do not change is not written.
 */
const LANE_SYNC = (key: string, delta: string, head: string, rhead: string) => `
  DELETE FROM queue_lane
   WHERE (${delta}) <= 0 AND lane = ${LANE_OF(key)} AND executing + (${delta}) = 0
     AND CASE WHEN ${head} THEN ${HEAD_OF(key, false)} IS NULL ELSE head IS NULL END;
  INSERT INTO queue_lane (lane, executing, head, rhead)
  SELECT ${LANE_OF(key)}, ${delta},
         CASE WHEN ${head} THEN ${HEAD_OF(key, false)} END,
         CASE WHEN ${rhead} THEN ${HEAD_OF(key, true)} END
   WHERE (${delta}) > 0 OR (${head} AND ${HEAD_OF(key, false)} IS NOT NULL)
      OR EXISTS (SELECT 1 FROM queue_lane WHERE lane = ${LANE_OF(key)})
  ON CONFLICT (lane) DO UPDATE SET
    executing = executing + excluded.executing,
    head = CASE WHEN ${head} THEN excluded.head ELSE head END,
    rhead = CASE WHEN ${rhead} THEN excluded.rhead ELSE rhead END
  WHERE excluded.executing <> 0
     OR (${head} AND head IS NOT excluded.head)
     OR (${rhead} AND rhead IS NOT excluded.rhead);`;

/**
 * The triggers of storage v30. Every change to an item's existence, state,
 * score, lane, or to the two columns that make it resumable, reaches the
 * lane record in the same statement. Exported for the tests that rebuild it.
 */
export const LANE_TRIGGERS = [
  // A new item only lowers its lane's heads or adds to its count, so it needs
  // no read: the common enqueue behind an earlier item writes nothing here.
  `CREATE TRIGGER IF NOT EXISTS queue_lane_insert AFTER INSERT ON queue_item
     WHEN NEW.state IN ('pending', 'executing')
   BEGIN
     INSERT INTO queue_lane (lane, executing, head, rhead)
     VALUES (${LANE_OF("NEW.concurrency_key")}, NEW.state = 'executing',
             CASE WHEN NEW.state = 'pending' THEN NEW.score END,
             CASE WHEN ${RESUMABLE("NEW.")} THEN NEW.score END)
     ON CONFLICT (lane) DO UPDATE SET
       executing = executing + excluded.executing,
       head = CASE WHEN head IS NULL OR excluded.head < head THEN COALESCE(excluded.head, head) ELSE head END,
       rhead = CASE WHEN rhead IS NULL OR excluded.rhead < rhead THEN COALESCE(excluded.rhead, rhead) ELSE rhead END
     WHERE excluded.executing <> 0
        OR (excluded.head IS NOT NULL AND (head IS NULL OR excluded.head < head))
        OR (excluded.rhead IS NOT NULL AND (rhead IS NULL OR excluded.rhead < rhead));
   END`,
  `CREATE TRIGGER IF NOT EXISTS queue_lane_delete AFTER DELETE ON queue_item
     WHEN OLD.state IN ('pending', 'executing')
   BEGIN
     ${LANE_SYNC("OLD.concurrency_key", "-(OLD.state = 'executing')", "OLD.state = 'pending'", `(${RESUMABLE("OLD.")})`)}
   END`,
  `CREATE TRIGGER IF NOT EXISTS queue_lane_update
     AFTER UPDATE OF state, score, concurrency_key, started, metered ON queue_item
     WHEN (OLD.state IN ('pending', 'executing') OR NEW.state IN ('pending', 'executing'))
      AND (OLD.state IS NOT NEW.state OR OLD.score IS NOT NEW.score
           OR OLD.concurrency_key IS NOT NEW.concurrency_key
           OR OLD.started IS NOT NEW.started OR OLD.metered IS NOT NEW.metered)
   BEGIN
     ${LANE_SYNC(
       "NEW.concurrency_key",
       "(NEW.state = 'executing') - (OLD.state = 'executing' AND OLD.concurrency_key IS NEW.concurrency_key)",
       "(OLD.state = 'pending' OR NEW.state = 'pending')",
       `((${RESUMABLE("OLD.")}) OR (${RESUMABLE("NEW.")}))`
     )}
   END`,
  // An item moved to another lane leaves the old one as well. Nothing in the
  // engine moves an item between lanes; this keeps the records right if
  // something ever does.
  `CREATE TRIGGER IF NOT EXISTS queue_lane_move AFTER UPDATE OF concurrency_key ON queue_item
     WHEN OLD.state IN ('pending', 'executing') AND OLD.concurrency_key IS NOT NEW.concurrency_key
   BEGIN
     ${LANE_SYNC("OLD.concurrency_key", "-(OLD.state = 'executing')", "OLD.state = 'pending'", `(${RESUMABLE("OLD.")})`)}
   END`,
];
