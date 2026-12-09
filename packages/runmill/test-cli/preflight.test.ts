/**
 * `runmill preflight` under Bun. The formatter is a pure function; the command
 * itself runs as a child process against a small server that records what it
 * was asked and answers with a canned report, so the exit codes a deploy
 * pipeline gates on are checked for real. The child is spawned without
 * blocking, because the server answers from this same process.
 */
import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
// @ts-expect-error the CLI ships plain ESM without type declarations
import { formatPreflight, formatWait } from "../bin/preflight-report.mjs";

const BIN = join(import.meta.dir, "../bin/runmill.mjs");
const checkedAt = Date.parse("2026-12-01T10:00:00.000Z");

const parked = {
  env: "production",
  checkedAt,
  tasks: [
    {
      taskId: "send-receipt",
      inFlight: 12,
      running: 0,
      waiting: 11,
      pendingVersion: 1,
      drifted: 2,
      versions: [
        { version: "8f2a1c0e", runs: 10, drifted: 2 },
        { runs: 2, drifted: 0 },
      ],
      lastResumeAt: checkedAt + (3 * 24 + 4) * 3_600_000,
      openWaits: 1,
      oldestUpdatedAt: checkedAt - 86_400_000,
      notStarted: 0,
    },
    {
      taskId: "import-csv",
      inFlight: 0,
      running: 0,
      waiting: 0,
      pendingVersion: 0,
      drifted: 0,
      versions: [],
      openWaits: 0,
      notStarted: 3,
    },
  ],
  totals: { inFlight: 12, drifted: 2, notStarted: 3 },
  objects: 6,
  coverage: { complete: true, since: checkedAt - 30 * 86_400_000 },
};

const empty = {
  env: "production",
  checkedAt,
  tasks: [],
  totals: { inFlight: 0, drifted: 0, notStarted: 0 },
  objects: 0,
  coverage: { complete: true, since: checkedAt },
};

describe("formatWait", () => {
  it("reads as days, hours, and minutes", () => {
    expect(formatWait(0)).toBe("due now");
    expect(formatWait(-5)).toBe("due now");
    expect(formatWait(30_000)).toBe("1m");
    expect(formatWait(40 * 60_000)).toBe("40m");
    expect(formatWait(5 * 3_600_000 + 12 * 60_000)).toBe("5h12m");
    expect(formatWait(2 * 3_600_000)).toBe("2h");
    expect(formatWait((3 * 24 + 4) * 3_600_000)).toBe("3d4h");
  });
});

describe("formatPreflight", () => {
  it("prints runs in flight per task, then the versions they last ran on", () => {
    const lines = formatPreflight(parked).split("\n");
    expect(lines[0]).toMatch(/^task\s+in flight\s+waiting\s+running\s+pending-version\s+drifted\s+longest wait$/);
    expect(lines[1]).toMatch(/^send-receipt\s+12\s+11\s+0\s+1\s+2\s+3d4h \(\+1 untimed\)$/);
    // A task with nothing in flight is not a row: its runs never started.
    expect(lines.some((l) => l.startsWith("import-csv"))).toBe(false);
    expect(lines).toContain("");
    const versions = lines.indexOf("") + 1;
    expect(lines[versions]).toMatch(/^task\s+last ran on\s+runs\s+drifted$/);
    expect(lines[versions + 1]).toMatch(/^send-receipt\s+8f2a1c0e\s+10\s+2$/);
    expect(lines[versions + 2]).toMatch(/^send-receipt\s+\(no version recorded\)\s+2\s+0$/);
    expect(lines.join("\n")).toContain("3 runs parked before their first pass are not counted");
    expect(lines.at(-1)).toBe("checked 6 index objects in production");
  });

  it("says when nothing is in flight, and names the filter", () => {
    expect(formatPreflight(empty, { tasks: ["send-receipt"] }).split("\n")[0]).toBe(
      "no runs in flight for send-receipt"
    );
  });

  it("warns while the one-time sweep for older runs is still going", () => {
    const text = formatPreflight({ ...empty, coverage: { complete: false, since: checkedAt - 1_000 } });
    expect(text).toContain("still looking for runs that parked before");
  });
});

describe("runmill preflight", () => {
  let server: ReturnType<typeof Bun.serve>;
  let answer: unknown = empty;
  const seen: string[] = [];
  const cwd = mkdtempSync(join(tmpdir(), "runmill-preflight-"));

  beforeAll(() => {
    server = Bun.serve({
      port: 0,
      fetch(req) {
        const url = new URL(req.url);
        seen.push(`${url.pathname}${url.search}`);
        if (req.headers.get("authorization") !== "Bearer k") {
          return Response.json({ error: "unauthorized" }, { status: 401 });
        }
        return Response.json(answer);
      },
    });
  });
  afterAll(() => server.stop(true));

  async function cli(...args: string[]) {
    const child = Bun.spawn(["node", BIN, "preflight", "--url", `http://localhost:${server.port}`, ...args], {
      cwd,
      stdout: "pipe",
      stderr: "pipe",
    });
    const [code, stdout, stderr] = await Promise.all([
      child.exited,
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
    ]);
    return { code, stdout, stderr };
  }
  const authed = (...args: string[]) => cli("--key", "k", ...args);

  it("sends each task filter, repeated or comma-separated", async () => {
    answer = empty;
    seen.length = 0;
    expect((await authed("--task", "send-receipt", "--task", "import-csv,charge")).code).toBe(0);
    expect(seen).toEqual(["/api/preflight?task=send-receipt&task=import-csv&task=charge"]);
  });

  it("exits 0 without --fail-on-runs whatever it finds", async () => {
    answer = parked;
    const out = await authed();
    expect(out.code).toBe(0);
    expect(out.stdout).toContain("send-receipt");
  });

  it("gates a deploy: exit 2 when runs are in flight, 0 when none are", async () => {
    answer = parked;
    const blocked = await authed("--fail-on-runs");
    expect(blocked.code).toBe(2);
    expect(blocked.stderr).toContain("12 run(s) in flight");
    answer = empty;
    expect((await authed("--fail-on-runs")).code).toBe(0);
  });

  it("fails closed while the check cannot yet see every parked run", async () => {
    answer = { ...empty, coverage: { complete: false, since: checkedAt } };
    expect((await authed("--fail-on-runs")).code).toBe(2);
    expect((await authed()).code).toBe(0);
  });

  it("prints the report as JSON with --json, and still gates", async () => {
    answer = parked;
    const out = await authed("--json", "--fail-on-runs");
    expect(out.code).toBe(2);
    expect(JSON.parse(out.stdout)).toEqual(parked);
  });

  it("exits 1 on an API error", async () => {
    const out = await cli("--key", "wrong", "--fail-on-runs");
    expect(out.code).toBe(1);
    expect(out.stderr).toContain("401");
  });
});
