/**
 * The engine alone. No task code lives here: the Node.js app in ../app serves
 * it, and this Worker dispatches every pass to it over HTTP while holding the
 * runs, queues, dashboard, and API.
 *
 * Run `bun run dev` here, then `bun run app` in a second terminal, then open
 * http://localhost:8788/admin/runmill.
 */
import { withRunmill } from "runmill";
import { createRunmill, createRunmillHandler } from "runmill/worker";

export const Runmill = createRunmill({ tasks: [] });

const runmillApi = createRunmillHandler();

export default {
  async fetch(req: Request, env: unknown, ctx: ExecutionContext): Promise<Response> {
    return withRunmill(env, ctx, async () => {
      const handled = await runmillApi(req, env);
      if (handled) return handled;
      return new Response("Runmill engine. Open /admin/runmill.", { status: 404 });
    });
  },
};
