/**
 * The dashboard's created-time presets must all be windows the default index
 * layout can answer. A preset past the listing ceiling only ever shows the
 * server's "narrow the window" error, which is how the 7 day preset broke when
 * the ceiling came down. The dashboard offers the presets that fit the window
 * the server reports (`listWindowMs` on `GET /api/environment`), and before
 * that arrives, the default layout's figure.
 */
import {
  DEFAULT_INDEX_BUCKET_MS,
  DEFAULT_INDEX_SHARDS,
  LIST_LOOKAHEAD_MS,
  MAX_QUERY_TARGETS,
  indexTargets,
  listWindowMs,
  validateIndexConfig,
} from "@runmill/engine";
import { describe, expect, it } from "vitest";
import {
  DEFAULT_LIST_WINDOW_MS,
  OPEN_START_MS,
  RANGE_PRESETS,
  offeredPresets,
  rangeMs,
} from "../../dashboard/src/lib/created";

/** Every `now` a listing could start at, give or take: random, and on and just off a bucket edge. */
function nows(): number[] {
  const out: number[] = [];
  const base = 1_765_000_000_000 - (1_765_000_000_000 % DEFAULT_INDEX_BUCKET_MS);
  for (const off of [0, 1, -1, DEFAULT_INDEX_BUCKET_MS / 2]) out.push(base + off);
  for (let i = 0; i < 200; i++) out.push(base + Math.floor(Math.random() * 30 * 86_400_000));
  return out;
}

describe("dashboard list presets", () => {
  it("the dashboard's default window is the server's on the default layout", () => {
    expect(listWindowMs()).toBe(DEFAULT_LIST_WINDOW_MS);
    expect(offeredPresets()).toEqual(offeredPresets(listWindowMs()));
  });

  it("every preset offered on the default layout fits under the listing ceiling", () => {
    const offered = offeredPresets(listWindowMs());
    // Up to and including 7 days; 14 and 30 days need a wider ceiling.
    expect(offered).toEqual(RANGE_PRESETS.filter((p) => !["14d", "30d"].includes(p)));
    for (const preset of offered) {
      for (const now of nows()) {
        expect(() =>
          indexTargets(
            now - rangeMs(preset)!,
            now + LIST_LOOKAHEAD_MS,
            DEFAULT_INDEX_SHARDS,
            DEFAULT_INDEX_BUCKET_MS,
            MAX_QUERY_TARGETS
          ),
          `${preset} at ${now}`
        ).not.toThrow();
      }
    }
  });

  it("an absolute window with only an end fits too", () => {
    for (const to of nows()) {
      expect(() =>
        indexTargets(to - OPEN_START_MS, to, DEFAULT_INDEX_SHARDS, DEFAULT_INDEX_BUCKET_MS, MAX_QUERY_TARGETS)
      ).not.toThrow();
    }
  });

  it("a wider ceiling offers the longer presets, and only the ones that fit", () => {
    const wide = { maxQueryTargets: 3_000 };
    validateIndexConfig(wide);
    const offered = offeredPresets(listWindowMs(wide));
    expect(offered).toContain("30d");
    for (const preset of offered) {
      for (const now of nows()) {
        indexTargets(now - rangeMs(preset)!, now + LIST_LOOKAHEAD_MS, 4, DEFAULT_INDEX_BUCKET_MS, 3_000);
      }
    }
  });

  it("names the shard counts the default ceiling accepts with hourly buckets", () => {
    const accepted = [];
    for (let shards = 1; shards <= 40; shards++) {
      try {
        validateIndexConfig({ shards });
        accepted.push(shards);
      } catch {
        // Rejected.
      }
    }
    expect(accepted).toEqual(Array.from({ length: 30 }, (_, i) => i + 1));
  });
});
