/**
 * Return the 32-bit FNV-1a hash used in step memo keys. A memo key combines
 * this hash with the step id's occurrence count, so reordering steps does not
 * change their keys.
 */
export function hashStepId(id: string): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < id.length; i++) {
    h ^= id.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return (h >>> 0).toString(16).padStart(8, "0");
}

/**
 * Pick the queue shard that owns a routing key. Producers share this function
 * so the same key always reaches the same shard Durable Object.
 */
export function shardIndexFor(key: string, shards: number): number {
  if (shards <= 1) return 0;
  return parseInt(hashStepId(key), 16) % shards;
}
