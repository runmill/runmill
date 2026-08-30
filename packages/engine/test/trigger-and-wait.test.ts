/**
 * A parent and its children share a queue with concurrency 1. The parent must
 * release its slot while waiting so each child can run. A failed child is
 * returned to the parent as a result instead of failing the parent.
 */
import {  env } from "cloudflare:test";
import superjson from "superjson";
import { beforeEach, describe, expect, it } from "vitest";
import { queueDOName, runDOName, type QueueStats, type RunSnapshot, type RunId } from "../src/index";
import { counters } from "./fixtures/worker";

declare module "cloudflare:test" {
  interface ProvidedEnv {
    RUNMILL: DurableObjectNamespace;
  }
}

interface QueueStub {
  enqueue(item: {
    env: string;
    queue: string;
    taskId: string;
    payload: string;
  }): Promise<{ runId: RunId }>;
  stats(): Promise<QueueStats>;
}

interface RunStub {
  getState(): Promise<RunSnapshot>;
}

let uniq = 0;
let testEnv = "";
beforeEach(() => {
  testEnv = `taw${++uniq}`;
});

describe("triggerAndWait", () => {
  it("drains a single-slot queue and returns failed children to the parent", async () => {
    const q = env.RUNMILL.get(
      env.RUNMILL.idFromName(queueDOName(testEnv, "solo"))
    ) as unknown as QueueStub;

    const { runId } = await q.enqueue({
      env: testEnv,
      queue: "solo",
      taskId: "import-csv",
      payload: superjson.stringify({ rows: [1, 2, 13, 4] }),
    });

    const parent = env.RUNMILL.get(
      env.RUNMILL.idFromName(runDOName(testEnv, runId))
    ) as unknown as RunStub;

    const deadline = Date.now() + 20_000;
    let snap: RunSnapshot | undefined;
    for (;;) {
      try {
        snap = await parent.getState();
        if (snap.status === "completed" || snap.status === "failed") break;
      } catch {
        // not dispatched yet
      }
      if (Date.now() > deadline) {
        throw new Error(`parent never settled with status ${snap?.status}; the queue may be deadlocked`);
      }
      await new Promise((r) => setTimeout(r, 15));
    }

    expect(snap!.status).toBe("completed");
    expect(superjson.parse(snap!.output!)).toEqual({ ok: [100, 200, 400], failed: 1 });
    // Each successful child ran exactly once despite parent replays.
    expect(counters["import-row.runs"]).toBe(3);
    // The queue drains without leaking slots or rows. A run reports its
    // terminal status just before the queue clears its item, so poll.
    let stats = await q.stats();
    for (let i = 0; i < 40 && stats.pending + stats.executing + stats.parked > 0; i++) {
      await new Promise((r) => setTimeout(r, 15));
      stats = await q.stats();
    }
    expect(stats).toEqual({ pending: 0, executing: 0, parked: 0, duePending: 0, lanes: 0, paused: false });
  });
});
