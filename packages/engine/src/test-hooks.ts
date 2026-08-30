import type { RunId } from "./id";
/**
 * Module-global hooks used by the test harness. The Durable Object reads them
 * on every replay pass. Production leaves them undefined. Environment keys
 * keep concurrent test engines separate inside Vitest's shared isolate.
 */

export interface StepFailureArgs {
  env: string;
  taskId: string;
  runId: RunId;
  stepId: string;
  /** 1-based attempt number for this step. */
  attempt: number;
}

export type StepFailureInjector = (args: StepFailureArgs) => Error | undefined;

let injector: StepFailureInjector | undefined;

/** Install the failure injector used by `engine.failStep(...)`. */
export function setStepFailureInjector(fn: StepFailureInjector | undefined): void {
  injector = fn;
}

export function stepFailureInjector(): StepFailureInjector | undefined {
  return injector;
}

/**
 * Sites where two writes are coupled: a state-guarded member write and the
 * counter bump or status flip that depends on it. Each one runs inside a
 * `transactionSync`, so a throw between the two statements rolls both back.
 *
 * The two `-repair` sites are not coupled writes. They are the settle-time
 * recounts that repair counter drift, and a test suppresses them to reproduce a
 * record written by an engine that had neither the transaction nor the recount,
 * which is the only way to reach the heal-on-read paths now that a live drift
 * is repaired the moment it appears.
 */
export type CoupledWriteSite =
  | "bulk-outcome"
  | "bulk-abort"
  | "bulk-repair"
  | "batch-outcome"
  | "batch-create"
  | "batch-repair"
  | "queue-admit";

export interface CoupledWriteArgs {
  env: string;
  site: CoupledWriteSite;
  /** Member ordinal at the member sites, the group size at `batch-create`. */
  ordinal?: number;
}

/**
 * What the engine should do at this site. An `Error` is thrown, which is the
 * transient storage fault the transaction exists to absorb. `"skip"` drops the
 * dependent write and lets the tick carry on, which is the damage the engine
 * used to leave behind. Anything else proceeds normally.
 */
export type CoupledWriteVerdict = Error | "skip" | undefined;

export type CoupledWriteInjector = (args: CoupledWriteArgs) => CoupledWriteVerdict;

let coupledWrite: CoupledWriteInjector | undefined;

/**
 * Install the fault injector that fires between the two halves of a coupled
 * write. Production leaves it undefined, so the check costs one comparison.
 */
export function setCoupledWriteInjector(fn: CoupledWriteInjector | undefined): void {
  coupledWrite = fn;
}

export function coupledWriteInjector(): CoupledWriteInjector | undefined {
  return coupledWrite;
}

const envOverrides = new Map<string, unknown>();

/** Set the `ctx.env` value for a test engine. */
export function setTestEnvOverride(env: string, vars: unknown): void {
  envOverrides.set(env, vars);
}

export function testEnvOverride(env: string): unknown {
  return envOverrides.get(env);
}

const envNames = new Map<string, string>();

/**
 * Set the environment name exposed to task code. The test harness addresses
 * Durable Objects with unique internal prefixes while tasks see `"test"`.
 */
export function setTestEnvName(env: string, publicName: string): void {
  envNames.set(env, publicName);
}

export function testEnvName(env: string): string | undefined {
  return envNames.get(env);
}
