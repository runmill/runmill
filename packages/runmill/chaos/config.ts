/**
 * Campaign sizing, read from bindings the Vitest config forwarded from the
 * shell. Defaults are chosen so `bun run test:chaos` finishes in a few
 * minutes; every one of them scales up from the environment without touching
 * a file.
 */
import { env } from "cloudflare:test";

const raw = (key: string): string | undefined => {
  const value = (env as unknown as Record<string, unknown>)[key];
  return typeof value === "string" && value.length > 0 ? value : undefined;
};

const numbers = (key: string): number[] | undefined =>
  raw(key)
    ?.split(",")
    .map((part) => Number(part.trim()))
    .filter((n) => Number.isFinite(n));

const integer = (key: string): number | undefined => {
  const value = Number(raw(key));
  return Number.isFinite(value) ? Math.floor(value) : undefined;
};

/** Fault rates swept across the main campaign, low to high. */
export const RATES: number[] = numbers("CHAOS_RATES") ?? [0.005, 0.02, 0.05, 0.1];

/** Episodes in the main campaign. Spread evenly over the rates. */
export const EPISODES: number = integer("CHAOS_EPISODES") ?? RATES.length * 2;

/** Explicit seeds. Without them, seeds are derived from a fixed base. */
export const SEEDS: number[] | undefined = numbers("CHAOS_SEEDS");

/** Actions drawn per episode. */
export const STEPS: number = integer("CHAOS_STEPS") ?? 34;

/** Upper bound on batch and bulk sizes. */
export const SCALE: number = integer("CHAOS_SCALE") ?? 6;

/**
 * Base seed. Fixed, so the default campaign is the same campaign every run:
 * a campaign that reseeds itself from the clock cannot be replayed, and a
 * finding that cannot be replayed is not a finding.
 */
export const BASE_SEED = 0x51ed;

/** Seed for episode `i`, either from `CHAOS_SEEDS` or derived from the base. */
export const seedFor = (i: number): number =>
  SEEDS && SEEDS.length > 0 ? SEEDS[i % SEEDS.length]! : BASE_SEED + i * 7919;

/** Rate for episode `i`, sweeping the configured rates in order. */
export const rateFor = (i: number): number => RATES[i % RATES.length]!;
