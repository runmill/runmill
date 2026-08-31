/**
 * Which Durable Object failures are worth trying again.
 *
 * This predicate decides whether a cross-object call retries, and every
 * `retryDOCall` site in the engine and the SDK reads it. Getting it wrong in
 * either direction is expensive: too narrow and a transient platform reset is
 * recorded as a permanent failure, too wide and a real error is retried until
 * it exhausts its budget and then reported late.
 *
 * The messages here are verbatim platform strings, which is the point. They do
 * not share a common shape, so the only way to keep the set honest is to write
 * down the ones that have actually been seen.
 */
import { describe, expect, it } from "vitest";
import { isRetryableDOError } from "../src/index";

describe("isRetryableDOError", () => {
  it("retries the platform resets it has been told about", () => {
    const resets = [
      "Error: /path/to/worker.ts changed, invalidating this Durable Object. Please retry the `DurableObjectStub#fetch()` call.",
      "Durable Object reset because its code was updated.",
      "Durable Object storage is no longer accessible.",
      // Seen on a deployed environment destroy, which stopped a walk that would
      // have finished. It says the object was reset, in none of the words above.
      "Durable Object storage operation exceeded timeout which caused object to be reset.",
      "out of memory: SQLITE_NOMEM",
    ];
    for (const message of resets) {
      expect(isRetryableDOError(new Error(message)), message).toBe(true);
    }
  });

  it("retries anything the platform explicitly marks retryable", () => {
    const err = Object.assign(new Error("something opaque"), { retryable: true });
    expect(isRetryableDOError(err)).toBe(true);
  });

  it("does not retry a failure that is the caller's own", () => {
    const real = [
      "run canceled",
      "engine object is not initialized. The first call must be start() or enqueue()",
      // A task that really did run out of memory is a failure, not a reset.
      // The SQLITE_NOMEM match is anchored on the token for this reason.
      "Error: out of memory while allocating the result buffer",
      "TypeError: cannot read properties of undefined",
    ];
    for (const message of real) {
      expect(isRetryableDOError(new Error(message)), message).toBe(false);
    }
    expect(isRetryableDOError(undefined)).toBe(false);
    expect(isRetryableDOError(null)).toBe(false);
    expect(isRetryableDOError("a string is not an error")).toBe(false);
  });
});
