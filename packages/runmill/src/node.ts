/**
 * Serve tasks from a Node.js HTTP server, which is what a container on
 * Vercel, Fly, or a machine of your own runs, or connect to the engine from a
 * machine with no address of its own:
 *
 *   import { connect } from "runmill/node";
 *   connect({ tasks, capacity: 2 });
 *
 * Serving:
 *
 *   import { serve } from "runmill/node";
 *   import * as tasks from "./tasks";
 *   serve({ tasks }).listen(Number(process.env.PORT ?? 80));
 *
 * `listen` registers the app with the engine once the server is up, so a
 * schedule declared here starts ticking without a request ever arriving.
 */
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { Readable } from "node:stream";
import { createServeHandler, type ServeHandler, type ServeOptions } from "./serve/index";

export type { ServeOptions, ServeHandler, RegisterResult } from "./serve/index";
export { connect, type ConnectOptions, type Runner, type RunnerSocket, type RunnerStatus } from "./runner";

export interface NodeServe {
  (req: IncomingMessage, res: ServerResponse): void;
  /** The Fetch-style handler underneath, for Hono, Express, or Fastify adapters. */
  handler: ServeHandler;
  /** Start an HTTP server on `port` and register the app with the engine. */
  listen(port: number, onListening?: () => void): Server;
}

function toRequest(req: IncomingMessage, signal: AbortSignal): Request {
  const host = req.headers.host ?? "localhost";
  const proto = (req.headers["x-forwarded-proto"] as string | undefined)?.split(",")[0] ?? "http";
  const url = `${proto}://${host}${req.url ?? "/"}`;
  const headers = new Headers();
  for (const [name, value] of Object.entries(req.headers)) {
    if (value === undefined) continue;
    headers.set(name, Array.isArray(value) ? value.join(", ") : value);
  }
  const method = req.method ?? "GET";
  const body =
    method === "GET" || method === "HEAD"
      ? undefined
      : (Readable.toWeb(req) as unknown as ReadableStream<Uint8Array>);
  return new Request(url, {
    method,
    headers,
    body,
    signal,
    // @ts-expect-error Node's fetch needs this for a streamed request body.
    duplex: "half",
  });
}

/**
 * Abort when the engine goes away mid-pass. The request stream closes as
 * soon as its body is read, so it cannot say that; the response closing
 * before it finished is what a dropped connection looks like.
 */
function disconnectSignal(res: ServerResponse): AbortSignal {
  const controller = new AbortController();
  res.on("close", () => {
    if (!res.writableFinished) controller.abort();
  });
  return controller.signal;
}

async function sendResponse(res: ServerResponse, response: Response): Promise<void> {
  const headers: Record<string, string> = {};
  response.headers.forEach((value, name) => {
    headers[name] = value;
  });
  res.writeHead(response.status, headers);
  if (!response.body) {
    res.end();
    return;
  }
  const reader = response.body.getReader();
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      if (!res.write(value)) await new Promise<void>((r) => res.once("drain", () => r()));
    }
  } finally {
    res.end();
  }
}

export function serve<Env = Record<string, unknown>>(opts: ServeOptions<Env>): NodeServe {
  const handler = createServeHandler(opts);
  const node = ((req: IncomingMessage, res: ServerResponse): void => {
    handler
      .fetch(toRequest(req, disconnectSignal(res)))
      .then((response) => sendResponse(res, response))
      .catch((err) => {
        console.error("[runmill] request failed", err);
        if (!res.headersSent) res.writeHead(500, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: err instanceof Error ? err.message : String(err) }));
      });
  }) as NodeServe;
  node.handler = handler;
  node.listen = (port, onListening) => {
    const server = createServer(node);
    server.listen(port, () => {
      onListening?.();
      handler.register().then(
        (result) => console.log(`[runmill] registered app "${result.app}" with ${result.tasks} task(s)`),
        (err) => console.warn(`[runmill] app registration failed: ${err instanceof Error ? err.message : err}`)
      );
    });
    return server;
  };
  return node;
}
