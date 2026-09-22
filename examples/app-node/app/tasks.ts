/**
 * Tasks served by the Node.js app. They are defined exactly as they would be
 * in a Worker; only where they run differs.
 */
import { logger, metadata, stream, task, wait } from "runmill";

export const echo = task({
  id: "echo",
  queue: { name: "app-echo", concurrency: 2 },
  run: async (payload: { text: string }, { step, run }) => {
    logger.info("echo starting", { text: payload.text, attempt: run.attempt });
    metadata.set("phase", "working");
    const upper = await step.do("upper", () => payload.text.toUpperCase());
    await stream("letters", upper.split(""));
    const length = await step.do("count", () => upper.length);
    metadata.set("phase", "done");
    return { upper, length, host: process.version };
  },
});

export const nap = task({
  id: "nap",
  run: async (payload: { seconds: number }, { step }) => {
    const before = await step.do("before", () => Date.now());
    await wait.for(`${payload.seconds}s`); // ends this pass; the engine invokes again later
    const after = await step.do("after", () => Date.now());
    return { sleptMs: after - before };
  },
});

export const parent = task({
  id: "parent",
  run: async (payload: { text: string }, ctx) => {
    const child = await ctx.triggerAndWait("echo", { text: payload.text });
    return { child };
  },
});

/**
 * Waits for an approval while staying resident: the app holds the pass, and
 * the completion reaches it without a second invocation. Complete it with
 * `POST /api/waitpoints/<key>/complete` on the engine.
 */
export const approve = task({
  id: "approve",
  run: async (payload: { key: string }, { step, wait }) => {
    const asked = await step.do("ask", () => Date.now());
    const decision = await wait.forToken<{ approved: boolean }>({ id: payload.key, timeout: "10m" });
    const answered = await step.do("record", () => Date.now());
    return { approved: decision.approved, waitedMs: answered - asked, pid: process.pid };
  },
});
