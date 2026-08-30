import superjson from "superjson";
import {
  executeReplay,
  MemoryMemoStore,
  completeToken,
  parseDuration,
  type ReplayOutcome,
  type RetryOptions,
  type TaskContext,
  type DurationInput,
} from "../src/index";

type TaskFn<P, Env> = (payload: P, ctx: TaskContext<Env>) => unknown | Promise<unknown>;

/**
 * Replay loop for core tests. It uses an injectable clock so tests can advance
 * timed suspensions without waiting for wall time.
 */
export function createHarness<P, Env = undefined>(
  run: TaskFn<P, Env>,
  opts: { payload: P; retry?: RetryOptions; env?: Env }
) {
  const store = new MemoryMemoStore();
  const warnings: string[] = [];
  let clock = 1_000_000; // arbitrary deterministic epoch
  let runAttempts = 0;
  let currentRun = run;

  async function pass(): Promise<ReplayOutcome> {
    const outcome = await executeReplay<P, Env>({
      run: currentRun,
      payload: superjson.stringify(opts.payload),
      store,
      now: () => clock,
      retry: opts.retry,
      runAttempts,
      env: opts.env as Env,
      warn: (m) => warnings.push(m),
    });
    runAttempts = outcome.runAttempts;
    return outcome;
  }

  /**
   * Replay until terminal, auto-advancing the clock through timed suspensions
   * (sleeps, retry backoffs). Stops at a token without a timeout. The caller
   * must complete that token and call `settle` again.
   */
  async function settle(maxPasses = 50): Promise<ReplayOutcome> {
    let outcome = await pass();
    let passes = 1;
    while (outcome.type === "suspended") {
      if (outcome.resumeAt === undefined) break; // token, external wake only
      if (passes++ >= maxPasses) throw new Error(`settle: exceeded ${maxPasses} passes`);
      clock = Math.max(clock, outcome.resumeAt);
      outcome = await pass();
    }
    return outcome;
  }

  return {
    store,
    warnings,
    pass,
    settle,
    advance: (d: DurationInput) => (clock += parseDuration(d)),
    nowMs: () => clock,
    getRunAttempts: () => runAttempts,
    setRun: (fn: TaskFn<P, Env>) => (currentRun = fn),
    completeToken: (tokenId: string, payload: unknown) =>
      completeToken(store, tokenId, superjson.stringify(payload)),
    output: (outcome: ReplayOutcome) =>
      outcome.type === "completed" ? superjson.parse(outcome.output) : undefined,
  };
}
