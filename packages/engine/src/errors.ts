/**
 * Fail the run immediately, without retrying the step or task body. User code
 * may catch this error like any other error.
 */
export class AbortRunError extends Error {
  override readonly name = "AbortRunError";
}

/**
 * Thrown into the task body when a step exhausts its retry budget.
 * User code may catch it to compensate for or roll back failed work. If it is
 * not caught, the run fails because replay would read the same failure from
 * the memo.
 */
export class StepError extends Error {
  override readonly name = "StepError";
  readonly stepId: string;
  readonly attempts: number;

  constructor(stepId: string, cause: unknown, attempts: number) {
    const msg = cause instanceof Error ? cause.message : String(cause);
    super(`step "${stepId}" failed after ${attempts} attempt(s): ${msg}`, { cause });
    this.stepId = stepId;
    this.attempts = attempts;
  }
}

/**
 * Thrown by `wait.forToken` when its timeout elapses and `onTimeout` is
 * `"fail"`, the default. User code may catch it. Otherwise, the run fails.
 */
export class WaitpointTimeoutError extends Error {
  override readonly name = "WaitpointTimeoutError";
  readonly tokenId?: string;

  constructor(tokenId?: string) {
    super(`waitpoint${tokenId ? ` "${tokenId}"` : ""} timed out`);
    this.tokenId = tokenId;
  }
}

/**
 * Reports unsupported usage, corrupt state, or a version mismatch. The engine
 * does not retry these errors.
 */
export class EngineError extends Error {
  override readonly name = "EngineError";
}
