/**
 * What names a `triggerAndWait` and a batch made in a task body, end to end
 * through the Worker: two branches that reach their calls in another order on
 * a later pass than on the first each get the child or batch they asked for,
 * identical calls are separate children, and a payload made afresh on every
 * pass fails the run instead of waiting on new children forever.
 */
import { env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { runDOName, type RunId, type RunSnapshot, type RunTrace } from "@runmill/engine";
import { spawnAfterToken, spawnDrifting, spawnFork, spawnTwice, trigCounts } from "./fixtures/worker";

declare module "cloudflare:test" {
  interface ProvidedEnv {
    RUNMILL: DurableObjectNamespace;
  }
}

const DO_ENV = "sdktest";
const vars = () => env as unknown as Record<string, unknown>;
const runStub = (runId: string) =>
  env.RUNMILL.get(env.RUNMILL.idFromName(runDOName(DO_ENV, runId as RunId))) as unknown as {
    getState(): Promise<RunSnapshot>;
    getTrace(): Promise<RunTrace>;
  };
let uniq = 0;
const tagFor = (what: string) => `si-${what}-${Date.now()}-${++uniq}`;

async function waitFor<T>(fn: () => Promise<T> | T, pred: (v: T) => boolean, ms = 25_000): Promise<T> {
  const deadline = Date.now() + ms;
  for (;;) {
    let last: unknown;
    try {
      const value = await fn();
      if (pred(value)) return value;
      last = value;
    } catch (err) {
      last = err instanceof Error ? err.message : String(err);
    }
    if (Date.now() > deadline) throw new Error(`waitFor timed out; last ${JSON.stringify(last)}`);
    await new Promise((r) => setTimeout(r, 25));
  }
}

/** Wait for every child the leaf counts under `tags` to have run, then a little longer for extras. */
async function ranOnce(tags: string[]): Promise<number[]> {
  await waitFor(() => tags.map((t) => trigCounts[t] ?? 0), (ns) => ns.every((n) => n >= 1));
  await new Promise((r) => setTimeout(r, 300));
  return tags.map((t) => trigCounts[t] ?? 0);
}

describe("calls reached in another order than on the first pass", () => {
  for (const mode of ["wait", "keyed", "batch-wait"] as const) {
    it(`${mode}: each branch gets its own child`, async () => {
      const tag = tagFor(mode);
      const parent = await spawnFork.trigger({ tag, mode }, { env: vars() });
      const out = (await parent.result({ timeoutMs: 25_000 })) as { a: string; b: string };
      expect(out).toEqual({ a: `${tag}:a`, b: `${tag}:b` });
      expect(await ranOnce([`${tag}:a`, `${tag}:b`])).toEqual([1, 1]);
    });
  }

  it("batch: each branch gets its own batch", async () => {
    const tag = tagFor("batch");
    const parent = await spawnFork.trigger({ tag, mode: "batch" }, { env: vars() });
    const out = (await parent.result({ timeoutMs: 25_000 })) as { a: string; b: string };
    expect(out.a).not.toBe(out.b);
    expect(await ranOnce([`${tag}:a`, `${tag}:b`])).toEqual([1, 1]);
  });
});

describe("what names a triggerAndWait", () => {
  it("two identical calls are two children, the same two on every pass", async () => {
    const tag = tagFor("twice");
    const parent = await spawnTwice.trigger({ tag }, { env: vars() });
    expect(await parent.result({ timeoutMs: 25_000 })).toEqual([true, true]);
    const trace = await runStub(parent.runId).getTrace();
    expect(new Set(trace.children.map((c) => c.runId)).size).toBe(2);
    await new Promise((r) => setTimeout(r, 300));
    expect(trigCounts[tag]).toBe(2);
  });

  it("a payload made afresh on every pass keeps one child in a sequential body", async () => {
    const tag = tagFor("drift");
    const parent = await spawnDrifting.trigger({ tag }, { env: vars() });
    expect(await parent.result({ timeoutMs: 25_000 })).toBe(tag);
    await new Promise((r) => setTimeout(r, 300));
    expect(trigCounts[tag]).toBe(1);
  });

  it("a payload made afresh on every pass beside another call fails the run, naming the task", async () => {
    const tag = tagFor("drift-beside");
    const parent = await spawnDrifting.trigger({ tag, beside: true }, { env: vars() });
    const snap = await waitFor(
      () => runStub(parent.runId).getState(),
      (s) => s.status === "failed" || s.status === "completed"
    );
    expect(snap.status).toBe("failed");
    expect(snap.error?.message).toContain('triggerAndWait of "trig-leaf"');
    expect(snap.error?.message).toContain("idempotencyKey");
    expect(snap.error?.message).toContain("step.do");
    expect(trigCounts[tag]).toBe(4);
  });

  it("a trigger keeps its child in a sequential body, until the body signs a token", async () => {
    const plain = tagFor("plain");
    await (await spawnAfterToken.trigger({ tag: plain, token: false }, { env: vars() })).result({ timeoutMs: 25_000 });
    // `wait.createToken` signs a token on every pass, outside the executor,
    // so the engine cannot tell it from a fetch a racing branch awaits: the
    // call after it is matched by its key or exact payload only, and a time
    // in the payload starts a child on each of the three passes.
    const signed = tagFor("signed");
    await (await spawnAfterToken.trigger({ tag: signed, token: true }, { env: vars() })).result({ timeoutMs: 25_000 });
    await new Promise((r) => setTimeout(r, 300));
    expect([trigCounts[plain], trigCounts[signed]]).toEqual([1, 3]);
  });
});
