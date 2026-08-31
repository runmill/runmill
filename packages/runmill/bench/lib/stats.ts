/**
 * Summary statistics and the small amount of scheduling the drivers share.
 *
 * Percentiles use nearest-rank on the sorted sample, which is the definition
 * that never invents a value the system did not produce. With samples in the
 * hundreds or thousands the difference from an interpolating definition is
 * below the noise floor of a public-internet round trip anyway, and reporting
 * an observed number keeps every figure traceable to one request.
 */

export interface Percentiles {
  n: number;
  min: number;
  p50: number;
  p95: number;
  p99: number;
  max: number;
  mean: number;
}

export function percentiles(samples: number[]): Percentiles {
  const sorted = [...samples].sort((a, b) => a - b);
  const at = (p: number): number =>
    sorted[Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1))]!;
  const sum = sorted.reduce((a, b) => a + b, 0);
  return {
    n: sorted.length,
    min: sorted[0] ?? 0,
    p50: at(50),
    p95: at(95),
    p99: at(99),
    max: sorted.at(-1) ?? 0,
    mean: sorted.length === 0 ? 0 : sum / sorted.length,
  };
}

export const round = (n: number, places = 0): number => {
  const f = 10 ** places;
  return Math.round(n * f) / f;
};

export const fmtPct = (p: Percentiles | undefined): string =>
  p === undefined
    ? "n/a"
    : `p50 ${round(p.p50)}ms p95 ${round(p.p95)}ms p99 ${round(p.p99)}ms max ${round(p.max)}ms`;

export const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

/**
 * Run `total` units of work with exactly `concurrency` in flight.
 *
 * Workers are long-lived and pull the next index themselves, so a slow unit
 * delays only itself. Chunking the range up front instead would let one slow
 * worker hold the whole run open with its share unfinished while the others
 * idle, which turns a throughput measurement into a measurement of the worst
 * unit.
 */
export async function pool(
  total: number,
  concurrency: number,
  work: (index: number) => Promise<void>
): Promise<void> {
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.min(concurrency, total) }, async () => {
      for (;;) {
        const i = next++;
        if (i >= total) return;
        await work(i);
      }
    })
  );
}

/**
 * Run `work` at a target rate for a duration, with each unit launched and not
 * awaited, so a slow unit shifts nothing later. Returns how many were started.
 *
 * The soak needs an open-loop generator: a closed loop that waits for each
 * response would quietly reduce its own offered load exactly when the system
 * slows down, which is the moment the load matters most.
 */
export async function openLoop(
  ratePerSec: number,
  durationMs: number,
  work: (index: number) => Promise<void>
): Promise<number> {
  const interval = 1000 / ratePerSec;
  const startedAt = Date.now();
  let launched = 0;
  const inflight: Array<Promise<void>> = [];
  while (Date.now() - startedAt < durationMs) {
    const target = startedAt + launched * interval;
    const wait = target - Date.now();
    if (wait > 0) await sleep(wait);
    const p = work(launched).catch(() => undefined);
    inflight.push(p);
    launched += 1;
    if (inflight.length > 500) inflight.splice(0, 250);
  }
  await Promise.allSettled(inflight);
  return launched;
}

/** Markdown table from a header row and body rows, for pasting into a report. */
export function table(headers: string[], rows: Array<Array<string | number>>): string {
  const line = (cells: Array<string | number>): string => `| ${cells.join(" | ")} |`;
  return [
    line(headers),
    line(headers.map(() => "---")),
    ...rows.map((r) => line(r)),
  ].join("\n");
}

export function nowStamp(): string {
  return new Date().toISOString().replace(/[:.]/g, "-");
}
