/**
 * The same tasks, served by connecting to the engine instead of listening.
 * Run several copies and the engine places each pass on the one with room.
 *
 *   RUNMILL_URL=http://localhost:8788/admin/runmill bun app/runner.ts
 *
 * It registers under the same app name as server.ts, because an app is
 * served either at a URL or by connected runners: whichever registered last
 * is where the engine sends passes. Run one or the other, not both.
 */
import { connect } from "runmill/node";
import * as tasks from "./tasks";

process.env.RUNMILL_URL ??= "http://localhost:8788/admin/runmill";

const runner = connect({
  tasks,
  app: "node-app",
  instance: process.env.RUNNER_NAME,
  capacity: Number(process.env.RUNNER_CAPACITY ?? 2),
  residentWaits: "2m",
  region: "local",
  onStatus: (status) => console.log("[runner]", status),
});

process.on("SIGINT", () => {
  void runner.close().then(() => process.exit(0));
});
