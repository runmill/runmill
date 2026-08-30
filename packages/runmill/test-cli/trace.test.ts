/**
 * The `runmill trace` tree printer runs under Bun with the rest of the CLI
 * tests. Formatting is a pure function, so these cases need no server.
 */
import { describe, expect, it } from "bun:test";
// @ts-expect-error the CLI ships plain ESM without type declarations
import { formatDuration, formatTrace } from "../bin/trace-tree.mjs";

const start = Date.parse("2026-08-28T10:00:00.000Z");

const trace = {
  run: {
    id: "run_01k3xt0000000000000000000",
    taskId: "generate-report",
    status: "failed",
    createdAt: start,
    dequeuedAt: start + 20,
    startedAt: start + 25,
    finishedAt: start + 1_500,
  },
  spans: [
    { id: "queue", kind: "queue", name: "queued", startedAt: start, endedAt: start + 20, status: "completed" },
    {
      id: "attempt:1",
      kind: "attempt",
      name: "attempt 1",
      startedAt: start + 25,
      endedAt: start + 1_500,
      status: "failed",
      error: { name: "StepError", message: "save failed" },
    },
    {
      id: "span:0",
      parentId: "attempt:1",
      kind: "step",
      name: "gather",
      startedAt: start + 30,
      endedAt: start + 60,
      status: "completed",
    },
    {
      id: "span:1",
      parentId: "attempt:1",
      kind: "wait",
      name: "hold",
      startedAt: start + 60,
      status: "waiting",
    },
  ],
  logs: [{ seq: 1, pass: 0, level: "info", message: "gathering", at: start + 31 }],
  children: [{ runId: "run_01k3xt0000000000000000001", taskId: "upsert-row", createdAt: start + 40, waited: true }],
};

describe("runmill trace", () => {
  it("prints a lifecycle header, an indented span tree, and counts", () => {
    const lines = formatTrace(trace).split("\n");

    expect(lines[0]).toBe("run run_01k3xt0000000000000000000  generate-report  failed");
    expect(lines[1]).toBe("created 2026-08-28T10:00:00.000Z  queued 20ms  ran 1.5s");

    // Child spans sit one level deeper than the attempt that opened them.
    expect(lines[2]).toContain("queue queued");
    expect(lines[3]).toContain("attempt attempt 1");
    expect(lines[3]).toContain("StepError");
    expect(lines[4]!.startsWith("    step gather")).toBe(true);
    // A span with no end is still open rather than zero length.
    expect(lines[5]).toContain("open");
    expect(lines[5]).toContain("waiting");

    expect(lines.at(-1)).toBe("1 log line, 1 child run");
  });

  it("plurals counts and renders a trace with no spans", () => {
    const bare = formatTrace({
      run: { id: "run_x", taskId: "noop", status: "running", createdAt: start },
      spans: [],
      logs: [],
      children: [],
    });
    expect(bare).toContain("no spans recorded");
    expect(bare.endsWith("0 log lines, 0 child runs")).toBe(true);
  });

  it("scales durations from milliseconds to hours", () => {
    expect(formatDuration(940)).toBe("940ms");
    expect(formatDuration(1_500)).toBe("1.5s");
    expect(formatDuration(90_000)).toBe("1m30s");
    expect(formatDuration(3_900_000)).toBe("1h5m");
  });
});
