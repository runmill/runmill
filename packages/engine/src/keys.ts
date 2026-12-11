/**
 * Prefix of the deduplication key a derived child run holds on its queue
 * shard, `child:<runId>`. A spawn, a batch member, and a trigger inside a task
 * body all name their child by a run id derived from the parent, and this key
 * is what turns a repeat of the call into a read of the run that exists.
 */
export const CHILD_KEY_PREFIX = "child:";

/** The `child:` key of a derived child run. */
export function childIdemKey(runId: string): string {
  return `${CHILD_KEY_PREFIX}${runId}`;
}

/**
 * Prefix of the deduplication key a schedule tick enqueues with,
 * `sched:<schedule key>:<tick>`, which is also the only record of the run's
 * schedule origin.
 */
export const SCHEDULE_KEY_PREFIX = "sched:";

/**
 * Every prefix the engine writes deduplication keys under. A caller's own key
 * may not start with one: the engine's keys are predictable from ids a caller
 * can see, and a caller's key that took one first would make the engine's
 * own call deduplicate onto the caller's run.
 */
export const ENGINE_KEY_PREFIXES: readonly string[] = [CHILD_KEY_PREFIX, SCHEDULE_KEY_PREFIX];

/** The engine prefix `key` starts with, if any. */
export function reservedKeyPrefix(key: string): string | undefined {
  return ENGINE_KEY_PREFIXES.find((prefix) => key.startsWith(prefix));
}

/** Thrown for a caller's idempotency key that starts with an engine prefix. */
export class ReservedIdempotencyKeyError extends Error {
  override readonly name = "ReservedIdempotencyKeyError";
  constructor(
    readonly key: string,
    readonly prefix: string
  ) {
    super(
      `idempotency key "${key}" starts with "${prefix}", which the engine reserves for its own ` +
        `keys (${ENGINE_KEY_PREFIXES.map((p) => `"${p}"`).join(", ")}). Choose a key without that prefix.`
    );
  }
}

/** Refuse a caller's idempotency key that starts with an engine prefix. */
export function assertCallerKey(key: string | undefined): void {
  if (key === undefined) return;
  const prefix = reservedKeyPrefix(key);
  if (prefix !== undefined) throw new ReservedIdempotencyKeyError(key, prefix);
}
