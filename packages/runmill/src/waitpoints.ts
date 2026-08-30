/**
 * Read the environment's waitpoint token directory from application code.
 * Calls go straight to the directory Durable Object, so they work inside a
 * Worker without HTTP.
 *
 * The directory lists the tokens that are still open: minted by
 * `wait.createToken`, parked on by a run through `wait.forToken`, or holding a
 * completion that arrived before any run waited. Completing a token is
 * `wait.complete(id, payload)`, which does not need the directory and works
 * for a token the listing never saw.
 *
 * Every row is written best effort, off the path that runs a task. A listing
 * can therefore lag or miss a token, and it is capped at
 * `WAITPOINT_DIRECTORY_CAP` rows; nothing about waiting, completing, or timing
 * out depends on it.
 */
import { retryDOCall, tokenDirDOName, type WaitpointRow } from "@runmill/engine";
import { resolveTarget } from "./env";

export type { WaitpointRow, WaitpointState } from "@runmill/engine";

interface WaitpointDirectoryStub {
  listWaitpoints(args: { env: string; limit?: number }): Promise<WaitpointRow[]>;
  getWaitpoint(args: { env: string; tokenId: string }): Promise<WaitpointRow | undefined>;
}

export interface WaitpointsListOptions {
  /** Rows to return, newest first. Defaults to 100, capped at 2,000. */
  limit?: number;
  /** Worker bindings to use when called outside `withRunmill`. */
  env?: unknown;
}

function directory(
  env: unknown,
  caller: string
): { envName: string; stub: WaitpointDirectoryStub } {
  const { envName, ns } = resolveTarget(env, caller);
  return {
    envName,
    stub: ns.get(ns.idFromName(tokenDirDOName(envName))) as unknown as WaitpointDirectoryStub,
  };
}

export const waitpoints = {
  /**
   * Open waitpoint tokens, newest first. An environment whose directory has
   * never been written returns an empty list.
   */
  async list(opts: WaitpointsListOptions = {}): Promise<WaitpointRow[]> {
    const { envName, stub } = directory(opts.env, "waitpoints.list");
    return retryDOCall(() => stub.listWaitpoints({ env: envName, limit: opts.limit }));
  },

  /**
   * One token's directory row, or `undefined` when the directory does not
   * list it. Absence is not proof that the id is unknown: a token completed,
   * timed out, or dropped past the row cap is simply no longer listed.
   */
  async get(tokenId: string, opts: { env?: unknown } = {}): Promise<WaitpointRow | undefined> {
    const { envName, stub } = directory(opts.env, "waitpoints.get");
    return retryDOCall(() => stub.getWaitpoint({ env: envName, tokenId }));
  },
};
