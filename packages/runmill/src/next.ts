/**
 * Serve tasks from a Next.js App Router route:
 *
 *   // app/api/runmill/route.ts
 *   import { serve } from "runmill/next";
 *   import * as jobs from "@/jobs";
 *   export const { GET, POST, PUT } = serve({ tasks: jobs });
 *   export const maxDuration = 300;
 *
 * Set `RUNMILL_URL` and `RUNMILL_API_KEY` in the project's environment.
 */
import { createServeHandler, type ServeOptions } from "./serve/index";

export type { ServeOptions, ServeHandler, RegisterResult } from "./serve/index";

type RouteHandler = (req: Request) => Promise<Response>;

export function serve<Env = Record<string, unknown>>(
  opts: ServeOptions<Env>
): { GET: RouteHandler; POST: RouteHandler; PUT: RouteHandler } {
  const handler = createServeHandler(opts);
  const route: RouteHandler = (req) => handler.fetch(req);
  return { GET: route, POST: route, PUT: route };
}
