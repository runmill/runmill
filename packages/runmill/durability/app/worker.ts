/**
 * Durability fixture Worker, default entry point.
 *
 * The admin API already exposes everything the driver needs to create work
 * (trigger with idempotency keys, batch-trigger, cancel, replay, bulk, queue
 * pause and resume, waitpoint completion) and everything it needs to read
 * state back. So this Worker adds almost nothing: a liveness probe that costs
 * no Durable Object round trip, and a boot counter so the driver can prove
 * which process answered a request.
 *
 * Retention is long here on purpose. Campaign C uses the short-retention entry
 * point instead; every other campaign asserts on runs that must still exist
 * when the assertion runs.
 */
import { createRunmill, createRunmillHandler, reconcileSchedules, withRunmill } from "runmill/worker";
import { durabilityConfig } from "./tasks";

export const Runmill = createRunmill(
  durabilityConfig({ completedRuns: "14d", failedRuns: "60d" })
);

const runmillApi = createRunmillHandler();

/**
 * Identifies this isolate. A restart mints a new one, so the driver can tell
 * "the new process answered" from "the old socket was still draining".
 *
 * Minted on the first request rather than at module scope: the Workers runtime
 * refuses random values and timers in global scope, and a Worker that throws
 * during module evaluation does not start at all.
 */
let bootId: string | undefined;
let bootedAt = 0;

let reconciled = false;

export default {
  async fetch(req: Request, env: unknown, ctx: ExecutionContext): Promise<Response> {
    if (bootId === undefined) {
      bootId = crypto.randomUUID();
      bootedAt = Date.now();
    }
    if (!reconciled) {
      reconciled = true;
      ctx.waitUntil(reconcileSchedules(env));
    }
    return withRunmill(env, ctx, async () => {
      const url = new URL(req.url);

      // Answered before the handler so it stays cheap and never fans out to a
      // Durable Object: the driver polls it hard while waiting for a restart.
      if (url.pathname === "/dur/health") {
        return Response.json({ ok: true, bootId, bootedAt, now: Date.now() });
      }

      const handled = await runmillApi(req, env);
      if (handled) return handled;
      return new Response("durability fixture", { status: 404 });
    });
  },
};
