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
