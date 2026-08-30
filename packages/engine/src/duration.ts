import { EngineError } from "./errors";

export type DurationInput = string | number;

const UNIT_MS: Record<string, number> = {
  ms: 1,
  millisecond: 1,
  milliseconds: 1,
  s: 1_000,
  sec: 1_000,
  secs: 1_000,
  second: 1_000,
  seconds: 1_000,
  m: 60_000,
  min: 60_000,
  mins: 60_000,
  minute: 60_000,
  minutes: 60_000,
  h: 3_600_000,
  hr: 3_600_000,
  hrs: 3_600_000,
  hour: 3_600_000,
  hours: 3_600_000,
  d: 86_400_000,
  day: 86_400_000,
  days: 86_400_000,
  w: 604_800_000,
  week: 604_800_000,
  weeks: 604_800_000,
};

const DURATION_RE = /^\s*(\d+(?:\.\d+)?)\s*([a-z]+)\s*$/i;

/** Parse `"5s"`, `"10m"`, `"2 days"`, `"1h"`, or a raw millisecond number. */
export function parseDuration(input: DurationInput): number {
  if (typeof input === "number") {
    if (!Number.isFinite(input) || input < 0) {
      throw new EngineError(`invalid duration: ${input}`);
    }
    return Math.round(input);
  }
  const m = DURATION_RE.exec(input);
  const unit = m ? UNIT_MS[m[2]!.toLowerCase()] : undefined;
  if (!m || unit === undefined) {
    throw new EngineError(
      `invalid duration: "${input}" (expected e.g. "30s", "10m", "2 days", or milliseconds)`
    );
  }
  return Math.round(parseFloat(m[1]!) * unit);
}
