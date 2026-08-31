/**
 * The driver's model of what it asked the engine to do.
 *
 * Round 1 could keep a model in the same isolate as the engine and trust every
 * call it made. This round cannot: the process is killed mid-request on
 * purpose, so a trigger can land, half-land, or never land, and the driver
 * often cannot tell which. Pretending otherwise is the fastest way to
 * manufacture a false finding ("run lost!" for a request that was never
 * accepted) or hide a real one ("nothing to check" for everything in flight).
 *
 * So every fact the model records carries how it was learned:
 *
 * - `confirmed`: the server returned a run id. The engine has accepted this
 *   run and owes it a terminal state. Violations here are HARD.
 * - `unknown`: the request never completed, because that is the request the
 *   kill landed on. The engine owes nothing: the run may not exist at all.
 *   These are counted, reported, and checked only one way round, "if it does
 *   exist it must be well formed", which can still catch a half-created run.
 *
 * The same split applies to batches and bulk actions.
 */

export type Origin = "confirmed" | "unknown";

/** What the driver expects a run to end up as. */
export type Expectation =
  /** Should reach completed, failed, or canceled. */
  | "terminal"
  /** Parked on a token the driver never completes. `waiting` forever is correct. */
  | "wait-open"
  /** Parked on a token the driver completed, so it must go on to terminal. */
  | "wait-closed"
  /**
   * Parked on a `wait.for` timer. Under `wrangler dev` the wake is unreachable
   * once the process that armed the alarm dies: local dev persists the alarm
   * to disk but never re-schedules it on boot, and a parked run is invisible to
   * every sweep the engine has. Held apart from `terminal` so the campaign
   * reports these as a platform limit rather than burying real findings under
   * dozens of identical stranded runs.
   */
  | "wait-timer"
  /**
   * Sitting on a queue the driver paused. Never dispatched, so it has no
   * object at all, and that is correct until the queue resumes.
   */
  | "queued-paused";

export interface RunRecord {
  runId: string;
  taskId: string;
  origin: Origin;
  expect: Expectation;
  cycle: number;
  phase: string;
  idempotencyKey?: string;
  deduplicated?: boolean;
  queue?: string;
  /** Set once the driver has completed this run's token. */
  tokenId?: string;
  canceled?: boolean;
  /** True for runs the driver created indirectly (batch members). */
  derived?: boolean;
}

export interface BatchRecord {
  batchId: string;
  origin: Origin;
  /** Members the driver asked for. Undefined when the request was interrupted. */
  total?: number;
  kind: "fire-and-forget" | "parent-wait";
  parentRunId?: string;
  cycle: number;
  phase: string;
}

export interface BulkRecord {
  bulkId: string;
  origin: Origin;
  kind: string;
  source: "selection" | "filter";
  /** Selection actions start acting immediately; filter actions need a confirm. */
  confirmed: boolean;
  targets: number;
  cycle: number;
  phase: string;
}

/** A request the driver issued whose fate it never learned. */
export interface LostRequest {
  what: string;
  cycle: number;
  phase: string;
  error: string;
  at: number;
}

export class DriverModel {
  readonly runs = new Map<string, RunRecord>();
  /** Key to every distinct run id the engine returned for it. */
  readonly idempotency = new Map<string, Set<string>>();
  readonly batches = new Map<string, BatchRecord>();
  readonly bulks = new Map<string, BulkRecord>();
  readonly pausedQueues = new Set<string>();
  readonly completedTokens = new Set<string>();
  readonly lost: LostRequest[] = [];
  readonly notes: string[] = [];

  cycle = 0;
  phase = "init";

  at(cycle: number, phase: string): this {
    this.cycle = cycle;
    this.phase = phase;
    return this;
  }

  addRun(runId: string, taskId: string, expect: Expectation, extra: Partial<RunRecord> = {}): RunRecord {
    const existing = this.runs.get(runId);
    if (existing) {
      // A deduplicated trigger returns a run the model already holds. Keep the
      // original record: its expectation came from the trigger that created it.
      return existing;
    }
    const record: RunRecord = {
      runId,
      taskId,
      origin: "confirmed",
      expect,
      cycle: this.cycle,
      phase: this.phase,
      ...extra,
    };
    this.runs.set(runId, record);
    return record;
  }

  addIdempotency(key: string, runId: string): void {
    let seen = this.idempotency.get(key);
    if (!seen) {
      seen = new Set();
      this.idempotency.set(key, seen);
    }
    seen.add(runId);
  }

  addBatch(batchId: string, record: Omit<BatchRecord, "batchId" | "cycle" | "phase">): void {
    if (this.batches.has(batchId)) return;
    this.batches.set(batchId, { batchId, cycle: this.cycle, phase: this.phase, ...record });
  }

  addBulk(bulkId: string, record: Omit<BulkRecord, "bulkId" | "cycle" | "phase">): void {
    if (this.bulks.has(bulkId)) return;
    this.bulks.set(bulkId, { bulkId, cycle: this.cycle, phase: this.phase, ...record });
  }

  addLost(what: string, error: string): void {
    this.lost.push({ what, cycle: this.cycle, phase: this.phase, error, at: Date.now() });
  }

  note(message: string): void {
    this.notes.push(`[cycle ${this.cycle}/${this.phase}] ${message}`);
  }

  /** Runs the engine has definitely accepted and therefore owes an outcome. */
  confirmedRuns(): RunRecord[] {
    return [...this.runs.values()].filter((r) => r.origin === "confirmed");
  }

  summary(): Record<string, number> {
    return {
      runs: this.runs.size,
      batches: this.batches.size,
      bulks: this.bulks.size,
      idempotencyKeys: this.idempotency.size,
      completedTokens: this.completedTokens.size,
      lostRequests: this.lost.length,
    };
  }
}
