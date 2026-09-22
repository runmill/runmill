/**
 * Bench fixture Worker, deployed to Cloudflare and driven over HTTPS.
 *
 * The admin API already exposes everything a driver needs to create load and
 * read state back, so this Worker adds only the three things the API cannot
 * provide:
 *
 * 1. `/bench/health`, answered before the handler and before any Durable
 *    Object call, so the driver can separate "the Worker is up" from "the
 *    engine is responsive". Under a flood those are different questions.
 * 2. `/bench/alert-sink`, a webhook receiver pointed at by the alert channel.
 *    Without a real receiver every delivery is recorded as failed, and a
 *    failed delivery cannot tell a rule that fired from a rule that did not.
 * 3. `/bench/tree`, which starts a `batchTriggerAndWait` parent from inside a
 *    run. The point of the tree scenario is the fan-out happening inside the
 *    Worker rather than from the driver, so the driver needs a way to ask for
 *    one without describing it over the wire.
 *
 * `RUNMILL_ENV` is `production` here on purpose. The URL is public, so the API
 * must fail closed, and running the bench against the locked configuration is
 * the only way its numbers describe a deployment anyone would actually ship.
 */
import { createRunmill, createRunmillHandler, reconcileSchedules, withRunmill } from "runmill/worker";
import { benchConfig, treeParent } from "./tasks";

export const Runmill = createRunmill(benchConfig({ spillTo: "SPILL" }));

const runmillApi = createRunmillHandler();

/**
 * Identifies this isolate. Cloudflare mints isolates freely, so the driver
 * uses the set of distinct boot ids it has seen, and the age of each, to tell
 * a cold start from a warm one when a latency sample looks wrong.
 */
let bootId: string | undefined;
let bootedAt = 0;
let requests = 0;

let reconciled = false;

export default {
  async fetch(req: Request, env: unknown, ctx: ExecutionContext): Promise<Response> {
    const receivedAt = Date.now();
    if (bootId === undefined) {
      bootId = crypto.randomUUID();
      bootedAt = receivedAt;
    }
    requests += 1;
    if (!reconciled) {
      reconciled = true;
      ctx.waitUntil(reconcileSchedules(env));
    }

    const url = new URL(req.url);

    // Answered ahead of everything, including auth: it must stay cheap enough
    // that polling it hard during a flood does not become part of the load.
    if (url.pathname === "/bench/health") {
      return Response.json({
        ok: true,
        bootId,
        bootedAt,
        // Zero on the request that minted this isolate, which is exactly the
        // sample the driver wants to be able to find.
        isolateAgeMs: receivedAt - bootedAt,
        requests,
        now: Date.now(),
      });
    }

    return withRunmill(env, ctx, async () => {
      if (url.pathname === "/bench/alert-sink" && req.method === "POST") {
        // Read and discard: an alert delivery is recorded as delivered by the
        // status alone, and the driver reads the outcome from the activity
        // log rather than from anything kept here.
        await req.text().catch(() => "");
        return Response.json({ received: true });
      }

      if (url.pathname === "/bench/tree" && req.method === "POST") {
        const key = (env as Record<string, unknown>).RUNMILL_API_KEY;
        const bearer = req.headers.get("Authorization")?.slice("Bearer ".length);
        if (typeof key === "string" && key.length > 0 && bearer !== key) {
          return Response.json({ error: "unauthorized" }, { status: 401 });
        }
        const size = Number(url.searchParams.get("size") ?? "100");
        const group = url.searchParams.get("group") ?? "tree";
        const run = await treeParent.trigger({ size, group });
        return Response.json({ runId: run.runId, size, group });
      }

      const handled = await runmillApi(req, env);
      if (handled) return handled;
      return new Response("runmill bench fixture", { status: 404 });
    });
  },
};
