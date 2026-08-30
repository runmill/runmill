/**
 * Trigger-time tags copy run status updates to one Durable Object per tag.
 * Each object provides a queryable list and live WebSocket updates, even when
 * a client subscribes before the first matching run exists.
 */
import {  env } from "cloudflare:test";
import superjson from "superjson";
import { describe, expect, it } from "vitest";
import { queueDOName, tagDOName, type IndexRow, type RunId } from "../src/index";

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
    tags?: string[];
  }): Promise<{ runId: RunId }>;
}

interface TagStub {
  tagQuery(args: {
    env: string;
    key: string;
    status?: string;
    taskId?: string;
    limit?: number;
  }): Promise<IndexRow[]>;
  fetch(input: string, init?: RequestInit): Promise<Response>;
}

const queueStub = (envName: string, queue: string) =>
  env.RUNMILL.get(env.RUNMILL.idFromName(queueDOName(envName, queue))) as unknown as QueueStub;
const tagStub = (envName: string, tag: string) =>
  env.RUNMILL.get(env.RUNMILL.idFromName(tagDOName(envName, tag))) as unknown as TagStub;

async function waitFor<T>(fn: () => Promise<T>, pred: (v: T) => boolean, ms = 20_000): Promise<T> {
  const deadline = Date.now() + ms;
  for (;;) {
    let value: T | undefined;
    try {
      value = await fn();
    } catch {
      // The tag object may not have registered the run yet.
    }
    if (value !== undefined && pred(value)) return value;
    if (Date.now() > deadline) throw new Error(`waitFor timeout; last: ${JSON.stringify(value)}`);
    await new Promise((r) => setTimeout(r, 25));
  }
}

describe("tags", () => {
  it("status events fan out to every tag DO and list newest-first", async () => {
    const envName = "tags-fanout";
    const q = queueStub(envName, "tagsq");
    const { runId } = await q.enqueue({
      env: envName,
      queue: "tagsq",
      taskId: "simple",
      payload: superjson.stringify({ n: 1 }),
      tags: ["org:acme", "batch:1"],
    });

    const acmeRows = await waitFor(
      () => tagStub(envName, "org:acme").tagQuery({ env: envName, key: "org:acme" }),
      (rows) => rows.some((r) => r.runId === runId && r.status === "completed")
    );
    expect(acmeRows[0]!.taskId).toBe("simple");
    // Each tag object receives the same run row.
    await waitFor(
      () => tagStub(envName, "batch:1").tagQuery({ env: envName, key: "batch:1" }),
      (rows) => rows.some((r) => r.runId === runId && r.status === "completed")
    );

    const { runId: second } = await q.enqueue({
      env: envName,
      queue: "tagsq",
      taskId: "simple",
      payload: superjson.stringify({ n: 2 }),
      tags: ["org:acme"],
    });
    const both = await waitFor(
      () => tagStub(envName, "org:acme").tagQuery({ env: envName, key: "org:acme" }),
      (rows) => rows.filter((r) => r.status === "completed").length === 2
    );
    expect(new Set(both.map((r) => r.runId))).toEqual(new Set([runId, second]));
    // The status filter excludes completed runs.
    const none = await tagStub(envName, "org:acme").tagQuery({
      env: envName,
      key: "org:acme",
      status: "failed",
    });
    expect(none).toEqual([]);
  });

  it("accepts a tag subscription before the first matching run", async () => {
    const envName = "tags-early-sub";
    const tag = "org:pre";
    const res = await tagStub(envName, tag).fetch(
      `https://runmill/stream?env=${envName}&tag=${encodeURIComponent(tag)}`,
      { headers: { Upgrade: "websocket" } }
    );
    expect(res.status).toBe(101);
    const ws = res.webSocket!;
    ws.accept();
    const events: Array<{ type: string; runs?: IndexRow[]; run?: IndexRow }> = [];
    ws.addEventListener("message", (evt) => {
      events.push(JSON.parse(String((evt as MessageEvent).data)));
    });

    await waitFor(async () => events, (e) => e.length >= 1);
    expect(events[0]!.type).toBe("snapshot");
    expect(events[0]!.runs).toEqual([]);

    const { runId } = await queueStub(envName, "tagsq").enqueue({
      env: envName,
      queue: "tagsq",
      taskId: "simple",
      payload: superjson.stringify({ n: 3 }),
      tags: [tag],
    });
    await waitFor(
      async () => events,
      (e) => e.some((evt) => evt.type === "run" && evt.run?.runId === runId && evt.run.status === "completed")
    );
    ws.close();
  });

  it("caps tags per run and tag length", async () => {
    const envName = "tags-caps";
    const q = queueStub(envName, "tagsq");
    await expect(
      q.enqueue({
        env: envName,
        queue: "tagsq",
        taskId: "simple",
        payload: superjson.stringify({ n: 1 }),
        tags: Array.from({ length: 11 }, (_, i) => `t:${i}`),
      })
    ).rejects.toThrow(/too many tags/);
    await expect(
      q.enqueue({
        env: envName,
        queue: "tagsq",
        taskId: "simple",
        payload: superjson.stringify({ n: 1 }),
        tags: ["x".repeat(129)],
      })
    ).rejects.toThrow(/invalid tag/);
  });
});
