// Every generated identifier is a TypeID (github.com/jetify-com/typeid): a
// lowercase type prefix, an underscore, and a UUIDv7 in Crockford base32. The
// prefix makes an id self-describing wherever it appears (logs, URLs, support
// requests), and the UUIDv7 suffix sorts ids of the same type by creation
// time at millisecond granularity. Implemented here rather than via the
// typeid-js package because its transitive ESM imports do not resolve under
// vitest-pool-workers, which runmill/test users depend on.

/**
 * A run identifier. The template form makes ids self-checking at the type
 * level: a waitpoint id or an arbitrary string does not compile where a run
 * id belongs. Untrusted strings (URL params, database columns from other
 * systems) narrow through `isRunId`.
 */
export type RunId = `run_${string}`;

/** A generated waitpoint token id. Caller-chosen token ids stay plain strings. */
export type WaitpointId = `wpt_${string}`;

/**
 * One batch trigger, stamped on every run it started. The prefix is `batch_`
 * rather than an abbreviation, because a batch id shows up in URLs and support
 * requests where the extra characters cost nothing and guessing does.
 */
export type BatchId = `batch_${string}`;

/**
 * One bulk action: an operator operation over runs that already exist, such as
 * replaying or canceling everything a filter matched. A bulk action is not a
 * batch and never mints one; a batch is runs created together by code, and a
 * bulk action only acts on runs that are already there.
 */
export type BulkId = `bulk_${string}`;

const ALPHABET = "0123456789abcdefghjkmnpqrstvwxyz";

const RUN_ID = /^run_[0-7][0-9a-hjkmnp-tv-z]{25}$/;
const WAITPOINT_ID = /^wpt_[0-7][0-9a-hjkmnp-tv-z]{25}$/;
const BATCH_ID = /^batch_[0-7][0-9a-hjkmnp-tv-z]{25}$/;
const BULK_ID = /^bulk_[0-7][0-9a-hjkmnp-tv-z]{25}$/;

/** True for a well-formed run id, narrowing the string to `RunId`. */
export function isRunId(value: string): value is RunId {
  return RUN_ID.test(value);
}

/** True for a well-formed generated waitpoint id, narrowing to `WaitpointId`. */
export function isWaitpointId(value: string): value is WaitpointId {
  return WAITPOINT_ID.test(value);
}

/** True for a well-formed batch id, narrowing the string to `BatchId`. */
export function isBatchId(value: string): value is BatchId {
  return BATCH_ID.test(value);
}

/** True for a well-formed bulk action id, narrowing the string to `BulkId`. */
export function isBulkId(value: string): value is BulkId {
  return BULK_ID.test(value);
}

function uuidv7Bytes(): Uint8Array {
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);
  let ms = BigInt(Date.now());
  for (let i = 5; i >= 0; i--) {
    bytes[i] = Number(ms & 0xffn);
    ms >>= 8n;
  }
  bytes[6] = (bytes[6]! & 0x0f) | 0x70;
  bytes[8] = (bytes[8]! & 0x3f) | 0x80;
  return bytes;
}

/** Encodes 16 bytes as the 26-character base32 suffix defined by the TypeID spec. */
function encodeSuffix(bytes: Uint8Array): string {
  let value = 0n;
  for (const byte of bytes) value = (value << 8n) | BigInt(byte);
  let out = "";
  for (let shift = 125n; shift >= 0n; shift -= 5n) {
    out += ALPHABET[Number((value >> shift) & 0x1fn)];
  }
  return out;
}

/** Mints a run id, `run_` followed by a base32 UUIDv7. */
export function newRunId(): RunId {
  return `run_${encodeSuffix(uuidv7Bytes())}`;
}

/** Mints a waitpoint token id, `wpt_` followed by a base32 UUIDv7. */
export function newWaitpointId(): WaitpointId {
  return `wpt_${encodeSuffix(uuidv7Bytes())}`;
}

/** Mints a batch id, `batch_` followed by a base32 UUIDv7. */
export function newBatchId(): BatchId {
  return `batch_${encodeSuffix(uuidv7Bytes())}`;
}

/** Mints a bulk action id, `bulk_` followed by a base32 UUIDv7. */
export function newBulkId(): BulkId {
  return `bulk_${encodeSuffix(uuidv7Bytes())}`;
}

/**
 * Mints the unique suffix of an R2 spill key: a bare base32 UUIDv7 with no
 * prefix, because the surrounding key already names the kind. Creation-time
 * ordering keeps a run's spilled objects listed in write order.
 */
export function newSpillSuffix(): string {
  return encodeSuffix(uuidv7Bytes());
}
