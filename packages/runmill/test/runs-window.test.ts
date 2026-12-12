/**
 * What keeping the dashboard's runs list live costs.
 *
 * The list used to poll by reading its whole loaded range again: scrolled to
 * 1,900 rows, every 12 seconds it read 1,900 rows' worth of index objects,
 * which a reviewer priced at about 800 to 2,900 Durable Object requests per
 * poll per visible tab. The window now reads a page at a time from where it
 * stopped, and a poll reads one first page and, by itself, each unfinished
 * row on screen below it.
 *
 * The listing here is a stand-in for `GET /api/runs` that counts the index
 * buckets each request reads, which is what the real one pays for.
 */
import { describe, expect, it } from "vitest";
import type { RunStatus } from "@runmill/engine";
import { loadTail, refreshWindow, type RunsWindow, type WindowRow } from "../../dashboard/src/lib/runs-window";

interface Row extends WindowRow {
  taskId: string;
  status: RunStatus;
  createdAt: number;
}

const BUCKET_MS = 600_000;
const MINUTE = 60_000;

class Listing {
  rows: Row[] = [];
  buckets = 0;
  pages = 0;
  runReads: string[] = [];

  constructor(count: number) {
    for (let i = 0; i < count; i++) this.add(`run_${String(i).padStart(5, "0")}`, i * MINUTE, "completed");
  }

  add(runId: string, at: number, status: RunStatus): void {
    this.rows = this.rows.filter((r) => r.runId !== runId);
    this.rows.push({
      runId,
      taskId: "t",
      status,
      createdAt: at,
      updatedAt: at,
      ...(status === "completed" ? { finishedAt: at } : {}),
    });
    this.rows.sort((a, b) => b.updatedAt - a.updatedAt || (a.runId < b.runId ? 1 : -1));
  }

  fetchPage = async ({ after, limit }: { after?: string; limit: number }) => {
    this.pages++;
    let from = 0;
    if (after !== undefined) {
      const [at, runId] = after.split(":");
      from =
        runId === undefined
          ? this.rows.findIndex((r) => r.updatedAt < Number(at))
          : this.rows.findIndex((r) => r.runId === runId) + 1;
      if (from < 0) from = this.rows.length;
    }
    const runs = this.rows.slice(from, from + limit);
    // Every bucket from the first row read through the last.
    const seen = new Set(runs.map((r) => Math.floor(r.updatedAt / BUCKET_MS)));
    this.buckets += Math.max(1, seen.size);
    const last = runs[runs.length - 1];
    const more = from + limit < this.rows.length;
    return { runs, next: more && last !== undefined ? `${last.updatedAt}:${last.runId}` : undefined };
  };

  fetchRun = async (runId: string) => {
    this.runReads.push(runId);
    const row = this.rows.find((r) => r.runId === runId);
    return row === undefined ? undefined : { status: row.status, finishedAt: row.finishedAt };
  };

  cost<T>(work: () => Promise<T>): Promise<{ value: T; buckets: number; pages: number }> {
    const [b, p] = [this.buckets, this.pages];
    return work().then((value) => ({ value, buckets: this.buckets - b, pages: this.pages - p }));
  }
}

async function scrolledTo1900(listing: Listing): Promise<RunsWindow<Row>> {
  let win = await loadTail(undefined, listing.fetchPage, 100);
  for (let i = 0; i < 6; i++) win = await loadTail(win, listing.fetchPage, 300);
  expect(win.runs).toHaveLength(1_900);
  return win;
}

describe("the runs list's poll", () => {
  it("reads what a first page reads, however far the list is scrolled", async () => {
    const listing = new Listing(3_000);
    const first = await listing.cost(() => loadTail(undefined, listing.fetchPage, 100));
    const win = await scrolledTo1900(listing);

    const onScreen = win.runs.slice(1_850, 1_880).map((r) => r.runId);
    const poll = await listing.cost(() => refreshWindow(win, listing.fetchPage, listing.fetchRun, onScreen, 100));
    expect(poll.pages).toBe(1);
    expect(poll.buckets).toBe(first.buckets);
    // What reading the loaded range again, as the list used to, costs.
    const before = await listing.cost(() => listing.fetchPage({ limit: 1_900 }));
    expect(before.buckets).toBeGreaterThan(15 * poll.buckets);
    // Finished rows on screen are not read again.
    expect(listing.runReads).toEqual([]);
  });

  it("reading more starts where the list stopped", async () => {
    const listing = new Listing(3_000);
    const win = await loadTail(undefined, listing.fetchPage, 100);
    const more = await listing.cost(() => loadTail(win, listing.fetchPage, 300));
    expect(more.value.runs).toHaveLength(400);
    expect(more.buckets).toBe(30);
  });

  it("shows new runs and moves a changed run up, once", async () => {
    const listing = new Listing(3_000);
    const start = 3_000 * MINUTE;
    listing.add("run_live", start, "running");
    let win = await scrolledTo1900(listing);
    expect(win.runs[0]!.runId).toBe("run_live");

    listing.add("run_new", start + 2 * MINUTE, "running");
    listing.add("run_live", start + 3 * MINUTE, "completed");
    win = await refreshWindow(win, listing.fetchPage, listing.fetchRun, ["run_live"], 100);
    expect(win.runs.slice(0, 2).map((r) => [r.runId, r.status])).toEqual([
      ["run_live", "completed"],
      ["run_new", "running"],
    ]);
    expect(win.runs.filter((r) => r.runId === "run_live")).toHaveLength(1);
    // The window keeps the size it was read to: the oldest row went, and the
    // next read resumes after the new last one.
    expect(win.runs).toHaveLength(1_900);
    const more = await loadTail(win, listing.fetchPage, 300);
    expect(new Set(more.runs.map((r) => r.runId)).size).toBe(2_200);
  });

  it("updates an unfinished run on screen that a burst of changes pushed below the first page", async () => {
    const listing = new Listing(3_000);
    listing.add("run_deep", 1_499 * MINUTE + 1, "waiting");
    const win = await scrolledTo1900(listing);
    const onScreen = win.runs.slice(1_490, 1_510).map((r) => r.runId);
    expect(onScreen).toContain("run_deep");

    // 150 runs change, and then the one on screen does.
    for (let i = 0; i < 150; i++) listing.add(`run_burst${i}`, 4_000 * MINUTE + i, "running");
    listing.add("run_deep", 4_000 * MINUTE + 30, "completed");
    const after = await refreshWindow(win, listing.fetchPage, listing.fetchRun, onScreen, 100);
    expect(after.runs.find((r) => r.runId === "run_deep")?.status).toBe("completed");
    // It alone was read by itself.
    expect(listing.runReads).toEqual(["run_deep"]);
  });
});
