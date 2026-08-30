import { describe, expect, it } from "vitest";
import {
  isBatchId,
  isBulkId,
  isRunId,
  isWaitpointId,
  newBatchId,
  newBulkId,
  newRunId,
  newSpillSuffix,
  newWaitpointId,
} from "../src/index";

const SUFFIX = /^[0-7][0-9a-hjkmnp-tv-z]{25}$/;

describe("typeid generation", () => {
  it("mints run ids with the run prefix and a spec-shaped suffix", () => {
    const id = newRunId();
    expect(id.startsWith("run_")).toBe(true);
    expect(id.slice(4)).toMatch(SUFFIX);
  });

  it("mints waitpoint ids with the wpt prefix", () => {
    const id = newWaitpointId();
    expect(id.startsWith("wpt_")).toBe(true);
    expect(id.slice(4)).toMatch(SUFFIX);
  });

  it("mints batch ids with the batch prefix, spelled out rather than abbreviated", () => {
    const id = newBatchId();
    expect(id.startsWith("batch_")).toBe(true);
    expect(id.slice("batch_".length)).toMatch(SUFFIX);
  });

  it("mints bulk action ids with the bulk prefix", () => {
    const id = newBulkId();
    expect(id.startsWith("bulk_")).toBe(true);
    expect(id.slice("bulk_".length)).toMatch(SUFFIX);
  });

  it("mints bare spill suffixes without a prefix", () => {
    expect(newSpillSuffix()).toMatch(SUFFIX);
  });

  it("never repeats", () => {
    const ids = new Set(Array.from({ length: 1000 }, () => newRunId()));
    expect(ids.size).toBe(1000);
  });

  it("sorts by creation time across millisecond boundaries", async () => {
    const first = newRunId();
    // workerd advances Date.now() only at I/O boundaries, so wait until the
    // clock has actually moved rather than trusting one timer to move it.
    const minted = Date.now();
    while (Date.now() === minted) {
      await new Promise((resolve) => setTimeout(resolve, 2));
    }
    const second = newRunId();
    expect(second > first).toBe(true);
  });
});

describe("id guards", () => {
  it("accepts generated ids and rejects other shapes", () => {
    expect(isRunId(newRunId())).toBe(true);
    expect(isWaitpointId(newWaitpointId())).toBe(true);
    expect(isRunId(newWaitpointId())).toBe(false);
    expect(isWaitpointId(newRunId())).toBe(false);
    expect(isRunId("run_short")).toBe(false);
    expect(isRunId("550e8400-e29b-41d4-a716-446655440000")).toBe(false);
  });

  it("keeps batch ids apart from every other prefix", () => {
    const batchId = newBatchId();
    expect(isBatchId(batchId)).toBe(true);
    // A batch id round-trips through a URL segment unchanged, which is what
    // the dashboard and the runs list filter carry it in.
    expect(decodeURIComponent(encodeURIComponent(batchId))).toBe(batchId);
    expect(isBatchId(newRunId())).toBe(false);
    expect(isBatchId(newWaitpointId())).toBe(false);
    expect(isRunId(batchId)).toBe(false);
    expect(isWaitpointId(batchId)).toBe(false);
    // The abbreviation the plan rejected is not a batch id either.
    expect(isBatchId(`bat_${batchId.slice("batch_".length)}`)).toBe(false);
    expect(isBatchId("batch_short")).toBe(false);
    expect(isBatchId("batch_")).toBe(false);
  });

  it("keeps bulk ids apart from batch ids, which they sit beside everywhere", () => {
    const bulkId = newBulkId();
    expect(isBulkId(bulkId)).toBe(true);
    expect(decodeURIComponent(encodeURIComponent(bulkId))).toBe(bulkId);
    // The two entities appear side by side in routes, listings, and the DO
    // name grammar, and neither guard may accept the other's ids.
    expect(isBulkId(newBatchId())).toBe(false);
    expect(isBatchId(bulkId)).toBe(false);
    expect(isBulkId(newRunId())).toBe(false);
    expect(isRunId(bulkId)).toBe(false);
    expect(isBulkId("bulk_short")).toBe(false);
    expect(isBulkId("bulk_")).toBe(false);
  });
});
