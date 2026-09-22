/**
 * Durability fixture Worker, short-retention entry point for campaign C.
 *
 * Identical to the default entry except that terminal runs are pruned seconds
 * after they finish rather than weeks. That turns the retention vacuum from
 * something you cannot observe in a test into the main event: every terminal
 * run arms an alarm a few seconds out, and killing the process repeatedly
 * inside that window is exactly the pressure the campaign is looking for.
 *
 * The Durable Object class name and the Worker name in the matching Wrangler
 * config are the same as the default entry, because they decide the namespace
 * id and therefore which objects on disk a process opens.
 */
import { createRunmill, createRunmillHandler, reconcileSchedules, withRunmill } from "runmill/worker";
import { durabilityConfig } from "./tasks";

export const Runmill = createRunmill(
  durabilityConfig({ completedRuns: "20s", failedRuns: "25s" })
);

const runmillApi = createRunmillHandler();

// Minted on first request: global scope forbids random values and timers.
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
      if (url.pathname === "/dur/health") {
        return Response.json({ ok: true, bootId, bootedAt, now: Date.now(), retention: "short" });
      }
      const handled = await runmillApi(req, env);
      if (handled) return handled;
      return new Response("durability fixture (short retention)", { status: 404 });
    });
  },
};
