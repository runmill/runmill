/**
 * A Node.js app that serves Runmill tasks. Point RUNMILL_URL at the engine
 * Worker's mount; the app registers itself when the server starts.
 *
 *   RUNMILL_URL=http://localhost:8788/admin/runmill bun app/server.ts
 */
import { serve } from "runmill/node";
import * as tasks from "./tasks";

const port = Number(process.env.PORT ?? 4100);
process.env.RUNMILL_URL ??= "http://localhost:8788/admin/runmill";
process.env.RUNMILL_APP ??= "node-app";
process.env.RUNMILL_APP_URL ??= `http://localhost:${port}/api/runmill`;

serve({ tasks, maxRuntime: "10m", residentWaits: "2m", region: "local" }).listen(port, () => {
  console.log(`app listening on http://localhost:${port}/api/runmill`);
});
