import superjson from "superjson";
import { AbortRunError, EngineError, StepError, WaitpointTimeoutError } from "../errors";
import { parseDuration, type DurationInput } from "../duration";
import { digest128, hashStepId } from "../hash";
import { deriveBatchId, deriveChildRunId, newBatchId, newRunId, type BatchId, type RunId } from "../id";
import { deserializeError, serializeError } from "../serialize";
import { byteLength } from "../storage/spill";
import {
  decodeBatchOutcome,
  type BatchMemberOptions,
  type BatchMemberSpec,
  type BatchOutcomePage,
  type BatchOutcomeQuery,
  type BatchRunResult,
  type BatchTriggerResult,
} from "../batch";
import {
  MAX_DRIFT_STEP_IDS,
  UNORDERED_SEQ,
  type ChildResult,
  type MemoEntry,
  type ReplayDrift,
  type ReplayOptions,
  type RecordTrigger,
  type ReplayOutcome,
  type ResolvedRetry,
  type ScheduleInfo,
  type ScheduleTickInfo,
  type RetryOptions,
  type SpanEvent,
  type StepContext,
  type StepOptions,
  type TaskContext,
  type TokenOptions,
  type TriggeredChild,
  type TriggerIdentity,
} from "./types";

export const DEFAULT_RETRY: ResolvedRetry = {
  maxAttempts: 3,
  backoff: "exponential",
  minDelayMs: 5_000,
  maxDelayMs: 600_000,
};

export function resolveRetry(base: ResolvedRetry, override?: RetryOptions): ResolvedRetry {
  if (!override) return base;
  return {
    maxAttempts: override.maxAttempts ?? base.maxAttempts,
    backoff: override.backoff ?? base.backoff,
    minDelayMs: override.minDelay !== undefined ? parseDuration(override.minDelay) : base.minDelayMs,
    maxDelayMs: override.maxDelay !== undefined ? parseDuration(override.maxDelay) : base.maxDelayMs,
  };
}

/** Delay before the (attempt+1)th try, after `attempt` failures. */
export function backoffDelay(retry: ResolvedRetry, attempt: number): number {
  if (retry.backoff === "fixed") return retry.minDelayMs;
  return Math.min(retry.minDelayMs * 2 ** (attempt - 1), retry.maxDelayMs);
}

/**
 * Where a step body's argument carries its trigger scope (see
 * `stepRecordTrigger`). A registered symbol, so an app that ends up with two
 * copies of this module still finds it.
 */
const STEP_TRIGGER = Symbol.for("runmill.stepRecordTrigger");

/**
 * The `recordTrigger` of the step attempt whose body received `step`, which
 * scopes a `trigger` made inside the step to that step. The SDK reads it when
 * it runs a step body, and installs it as the ambient context's own, so a
 * call is scoped by the async context it was made in rather than by whichever
 * step happens to be executing: a trigger beside a running step, in a branch
 * of the body, belongs to the body.
 */
export function stepRecordTrigger(step: StepContext): RecordTrigger | undefined {
  return (step as { [STEP_TRIGGER]?: RecordTrigger })[STEP_TRIGGER];
}

/**
 * Run one replay pass by invoking the task function against its memo.
 * Completed steps return cached results. The first unfinished sleep, retry
 * delay, or token wait suspends the pass.
 *
 * Parking leaves its promise unsettled, so user error handling cannot catch
 * suspension as an exception. The executor returns the suspension outcome
 * through a second promise raced against the task body. Engine calls made by
 * code that continues after suspension are skipped and produce a warning.
 */
export async function executeReplay<P, Env>(opts: ReplayOptions<P, Env>): Promise<ReplayOutcome> {
  const { store, now } = opts;
  const warn = opts.warn ?? (() => {});
  const taskRetry = resolveRetry(DEFAULT_RETRY, opts.retry);
  const runAttempts = opts.runAttempts ?? 0;

  const entries = new Map<string, MemoEntry>();
  for (const e of store.all()) entries.set(e.key, e);
  // What earlier passes recorded, as this pass found it. Drift is judged
  // against this set only: an entry this pass creates is the frontier, never
  // evidence that the code changed.
  const recorded = new Set(entries.keys());

  const counters = new Map<string, number>();
  const encountered = new Set<string>();
  let seq = 0;
  let closed = false; // a suspension won this pass
  let done = false; // the pass returned (any outcome)
  let driftWarned = false;
  let executing: string | null = null;
  /**
   * True once the body did something no earlier pass recorded: started a step
   * for the first time, or parked on (or passed) a sleep or token wait it had
   * never reached. Only a pass that got this far can say anything about the
   * recorded entries it skipped, because only then is it past them.
   */
  let progressed = false;
  const reordered = { ids: [] as string[], keys: new Set<string>() };
  /**
   * Operations the body was handed and that have not settled yet. Each one is
   * released by a reaction registered on its promise before the body sees
   * the promise, so the release always runs before any code that awaited it.
   * A memoized result that is already resolved still counts until that
   * reaction runs, one microtask later: a body that starts another operation
   * in the same turn did not wait for the first.
   */
  let outstanding = 0;
  /**
   * True from the first operation that began while another was outstanding.
   * Before that, every operation began after the previous one was delivered,
   * so the pass walked one chain and positions are a property of the code.
   * From then on, which operation reaches the engine next depends on which
   * of the concurrent ones settles first: a token completed early, a memoized
   * result against a step executing for real. Order is not judged past that
   * point, and entries this pass creates past it are marked unordered so no
   * later pass judges them either. It stays set: once branches interleave,
   * positions after them depend on how they interleaved.
   */
  let concurrent = false;
  /**
   * True when the engine refused an operation because the pass had already
   * ended. Only concurrent code can do that: one branch parked or finished
   * the pass while another was still on its way to its next operation, which
   * may be a recorded one this pass therefore never reached.
   */
  let cutOff = false;
  /**
   * Keys of the child and batch tokens whose spawn this pass met, for spawns
   * whose token unchanged code awaits right after the spawn returns: a batch
   * the run waits on, and a single child. A legacy batch of several children
   * is left out, because it awaits them one by one across passes.
   */
  const spawnedWaits = new Set<string>();

  let onSuspend!: (o: ReplayOutcome) => void;
  const suspensionP = new Promise<ReplayOutcome>((r) => (onSuspend = r));

  const never = () => new Promise<never>(() => {});

  function suspend(outcome: ReplayOutcome): Promise<never> {
    if (!closed && !done) {
      closed = true;
      onSuspend(outcome);
    }
    return never();
  }

  /**
   * Memo key the next call for `id` will take, without consuming it. A caller
   * that has to know an operation's key before performing it reads it here, so
   * the key it derives from is the one the operation actually records.
   */
  function peekKey(id: string): string {
    return `${hashStepId(id)}#${counters.get(id) ?? 0}`;
  }

  function nextKey(id: string): { key: string; mySeq: number } {
    if (outstanding > 0) concurrent = true;
    const key = peekKey(id);
    counters.set(id, (counters.get(id) ?? 0) + 1);
    return { key, mySeq: seq++ };
  }

  /** The `seq` a new entry at this position is stored with. */
  function seqToRecord(mySeq: number): number {
    return concurrent ? UNORDERED_SEQ + mySeq : mySeq;
  }

  /** Whether the body attempt this pass runs recorded `entry`. */
  function ofThisAttempt(entry: MemoEntry): boolean {
    return (entry.bodyAttempt ?? 0) === runAttempts;
  }

  /** Count an operation as outstanding until its promise settles. */
  function track<T>(p: Promise<T>): Promise<T> {
    outstanding += 1;
    const release = () => {
      outstanding -= 1;
    };
    p.then(release, release);
    return p;
  }

  function persist(entry: MemoEntry): void {
    entries.set(entry.key, entry);
    store.put(entry);
  }

  const emitSpan = opts.emitSpan ?? (() => {});

  /**
   * Span of a parked operation. A child-completion token reports the child it
   * waits for, so the trace can link the two runs. `startedAt` is the memo
   * entry's creation time, which is the moment the run parked, even when the
   * span closes on a later pass.
   */
  function waitSpan(entry: MemoEntry, patch: Partial<SpanEvent>): SpanEvent {
    const childRunId = entry.tokenId?.startsWith("$child:")
      ? (entry.tokenId.slice("$child:".length) as RunId)
      : undefined;
    return {
      key: entry.key,
      kind: childRunId !== undefined ? "child" : "wait",
      name: entry.id,
      execution: 1,
      startedAt: entry.createdAt,
      status: "waiting",
      childRunId,
      resumeAt: entry.resumeAt,
      tokenId: entry.tokenId,
      ...patch,
    };
  }

  function checkDrift(entry: MemoEntry, mySeq: number): void {
    encountered.add(entry.key);
    if (entry.seq < 0) {
      // Pre-created entry (batch child token) meeting its await for the
      // first time. Assign its real position without reporting order drift.
      // SQLite storage never rewrites `seq`, so this branch runs on every
      // pass for such an entry, and every pass skips the comparison.
      entry.seq = seqToRecord(mySeq);
      persist(entry);
      return;
    }
    // An earlier body attempt may have taken another path to this entry,
    // so its position says nothing about this attempt's code.
    if (!ofThisAttempt(entry)) return;
    // Order is only a property of the code along one chain of operations:
    // this pass's, up to its first concurrent operation, and the recording
    // pass's, which marked the entry if it was past its own.
    if (concurrent || entry.seq >= UNORDERED_SEQ) return;
    if (entry.seq !== mySeq) {
      if (!reordered.keys.has(entry.key)) {
        reordered.keys.add(entry.key);
        if (!reordered.ids.includes(entry.id) && reordered.ids.length < MAX_DRIFT_STEP_IDS) {
          reordered.ids.push(entry.id);
        }
      }
      if (!driftWarned) {
        driftWarned = true;
        warn(
          `step order drift: "${entry.id}" was recorded at position ${entry.seq}, ` +
            `now encountered at ${mySeq}. Memoized results are matched by id, not ` +
            `position, so the cached result is still valid. Review the deploy if the reorder was unexpected.`
        );
      }
    }
  }

  function closedGuard(what: string): boolean {
    if (!closed && !done) return false;
    cutOff = true;
    warn(
      `${what} called after the run suspended. This code continued past a wait, ` +
        `for example through Promise.race. The engine skipped the call.`
    );
    return true;
  }

  /**
   * Hand an oversized result to the host, which returns the reference stored
   * in its place. Results that fit report no work, so persisting a normal step
   * stays in the same turn as its callback.
   */
  function hostSpill(result: string): Promise<string> | undefined {
    const threshold = opts.spillThreshold;
    if (!opts.spillValue || threshold === undefined) return undefined;
    if (byteLength(result) <= threshold) return undefined;
    return opts.spillValue("step", result);
  }

  async function attemptStep(
    entry: MemoEntry,
    stepOpts: StepOptions,
    fn: (step: { attempt: number }) => unknown
  ): Promise<unknown> {
    if (executing !== null) {
      throw new EngineError(
        `parallel steps are not supported: step "${entry.id}" started while ` +
          `"${executing}" was still executing. Await each step sequentially.`
      );
    }
    executing = entry.id;
    entry.attempts += 1;
    const execution = entry.attempts;
    const startedAt = now();
    const stepSpan = (patch: Partial<SpanEvent>): SpanEvent => ({
      key: entry.key,
      kind: "step",
      name: entry.id,
      execution,
      startedAt,
      status: "running",
      ...patch,
    });
    emitSpan(stepSpan({}));
    try {
      const injected = opts.injectStepFailure?.(entry.id, entry.attempts);
      if (injected) throw injected;
      const step: StepContext = { attempt: entry.attempts };
      Object.defineProperty(step, STEP_TRIGGER, { value: stepTriggers(entry.key) });
      const value = await fn(step);
      if (closed || done) {
        emitSpan(stepSpan({ endedAt: now(), status: "completed" }));
        warn(`step "${entry.id}" finished after the run suspended; its result was discarded for this pass`);
        return never();
      }
      const result = superjson.stringify(value);
      const spilled = hostSpill(result);
      entry.status = "completed";
      entry.result = spilled === undefined ? result : await spilled;
      entry.error = undefined;
      entry.resumeAt = undefined;
      persist(entry);
      emitSpan(stepSpan({ endedAt: now(), status: "completed" }));
      return value;
    } catch (err) {
      if (closed || done) {
        emitSpan(stepSpan({ endedAt: now(), status: "failed", error: serializeError(err) }));
        return never();
      }
      if (err instanceof AbortRunError) {
        entry.status = "failed";
        entry.aborted = true;
        entry.error = serializeError(err);
        persist(entry);
        emitSpan(stepSpan({ endedAt: now(), status: "failed", error: entry.error }));
        throw err;
      }
      if (err instanceof EngineError) {
        emitSpan(stepSpan({ endedAt: now(), status: "failed", error: serializeError(err) }));
        throw err;
      }
      const retry = resolveRetry(taskRetry, stepOpts.retry);
      if (entry.attempts >= retry.maxAttempts) {
        entry.status = "failed";
        entry.error = serializeError(err);
        persist(entry);
        emitSpan(stepSpan({ endedAt: now(), status: "failed", error: entry.error }));
        throw new StepError(entry.id, err, entry.attempts);
      }
      const resumeAt = now() + backoffDelay(retry, entry.attempts);
      entry.status = "pending";
      entry.resumeAt = resumeAt;
      entry.error = serializeError(err);
      persist(entry);
      emitSpan(stepSpan({ endedAt: now(), status: "failed", error: entry.error, resumeAt }));
      return suspend({ type: "suspended", reason: "retry", key: entry.key, resumeAt, runAttempts });
    } finally {
      executing = null;
    }
  }

  function stepDo(id: string, optsOrFn: unknown, maybeFn?: unknown): Promise<unknown> {
    return track(stepDoUntracked(id, optsOrFn, maybeFn));
  }

  function stepDoUntracked(id: string, optsOrFn: unknown, maybeFn?: unknown): Promise<unknown> {
    const stepOpts: StepOptions = typeof optsOrFn === "function" ? {} : ((optsOrFn as StepOptions) ?? {});
    const fn = (typeof optsOrFn === "function" ? optsOrFn : maybeFn) as
      | ((step: { attempt: number }) => unknown)
      | undefined;
    if (typeof fn !== "function") {
      return Promise.reject(new EngineError(`step.do("${id}") requires a function`));
    }
    if (closedGuard(`step.do("${id}")`)) return never();

    const { key, mySeq } = nextKey(id);
    const existing = entries.get(key);
    if (existing) {
      checkDrift(existing, mySeq);
      if (existing.status === "completed") {
        return Promise.resolve(superjson.parse(existing.result!));
      }
      if (existing.status === "failed") {
        if (existing.aborted) {
          return Promise.reject(new AbortRunError(existing.error?.message ?? "aborted"));
        }
        return Promise.reject(new StepError(id, deserializeError(existing.error), existing.attempts));
      }
      // This retry was scheduled by an earlier pass.
      if (existing.resumeAt !== undefined && existing.resumeAt > now()) {
        return suspend({
          type: "suspended",
          reason: "retry",
          key,
          resumeAt: existing.resumeAt,
          runAttempts,
        });
      }
      if (opts.beforeStep?.(id) === "detach") {
        return suspend({ type: "suspended", reason: "detach", key, resumeAt: now(), runAttempts });
      }
      return attemptStep(existing, stepOpts, fn);
    }

    if (opts.beforeStep?.(id) === "detach") {
      return suspend({ type: "suspended", reason: "detach", key, resumeAt: now(), runAttempts });
    }
    const entry: MemoEntry = {
      key,
      id,
      kind: "step",
      seq: seqToRecord(mySeq),
      status: "pending",
      attempts: 0,
      createdAt: now(),
      bodyAttempt: runAttempts,
    };
    encountered.add(key);
    entries.set(key, entry);
    progressed = true;
    return attemptStep(entry, stepOpts, fn);
  }

  /**
   * Park on a wait, or stay resident when the host offers to. A resident
   * wait keeps the pass alive: the host settles its promise when the sleep
   * elapses or the token completes, the entry is recorded as it would be on
   * the next pass, and the body continues here. `detach` parks the wait the
   * ordinary way, ending the pass.
   */
  function stay(entry: MemoEntry, park: () => Promise<never>): Promise<unknown> {
    const resident = opts.residentWait?.(entry);
    if (resident === undefined) return park();
    return resident.then((result) => {
      if (closed || done) return never();
      if (result.type === "detach") return park();
      if (result.type === "failed") {
        entry.status = "failed";
        entry.error = result.error;
        persist(entry);
        emitSpan(waitSpan(entry, { endedAt: now(), status: "failed", error: entry.error }));
        throw new WaitpointTimeoutError(entry.tokenId);
      }
      entry.status = "completed";
      if (result.result !== undefined) entry.result = result.result;
      if (entry.kind === "token") entry.resumeAt = undefined;
      persist(entry);
      emitSpan(waitSpan(entry, { endedAt: now(), status: "completed" }));
      return entry.kind === "token" ? superjson.parse(entry.result ?? "null") : undefined;
    });
  }

  function parkSleep(id: string, resumeAtOf: () => number): Promise<void> {
    return track(parkSleepUntracked(id, resumeAtOf));
  }

  function parkSleepUntracked(id: string, resumeAtOf: () => number): Promise<void> {
    if (closedGuard(`wait ("${id}")`)) return never();
    const { key, mySeq } = nextKey(id);
    const existing = entries.get(key);
    if (existing) {
      checkDrift(existing, mySeq);
      if (existing.status === "completed") return Promise.resolve();
      if (existing.resumeAt !== undefined && existing.resumeAt <= now()) {
        existing.status = "completed";
        persist(existing);
        emitSpan(waitSpan(existing, { endedAt: now(), status: "completed" }));
        return Promise.resolve();
      }
      return stay(existing, () =>
        suspend({ type: "suspended", reason: "sleep", key, resumeAt: existing.resumeAt, runAttempts })
      ) as Promise<void>;
    }
    const resumeAt = resumeAtOf();
    const entry: MemoEntry = {
      key,
      id,
      kind: "sleep",
      seq: seqToRecord(mySeq),
      status: "pending",
      attempts: 0,
      resumeAt,
      createdAt: now(),
      bodyAttempt: runAttempts,
    };
    encountered.add(key);
    progressed = true;
    if (resumeAt <= now()) {
      entry.status = "completed";
      persist(entry);
      emitSpan(waitSpan(entry, { endedAt: now(), status: "completed" }));
      return Promise.resolve();
    }
    persist(entry);
    emitSpan(waitSpan(entry, {}));
    return stay(entry, () =>
      suspend({ type: "suspended", reason: "sleep", key, resumeAt, runAttempts })
    ) as Promise<void>;
  }

  function forToken(tokenOpts: TokenOptions = {}): Promise<unknown> {
    return track(forTokenUntracked(tokenOpts));
  }

  function forTokenUntracked(tokenOpts: TokenOptions): Promise<unknown> {
    const stepId = tokenOpts.id !== undefined ? `$token:${tokenOpts.id}` : "$token";
    if (closedGuard(`wait.forToken ("${stepId}")`)) return never();
    const { key, mySeq } = nextKey(stepId);
    const existing = entries.get(key);
    if (existing) {
      checkDrift(existing, mySeq);
      if (existing.status === "completed") {
        emitSpan(waitSpan(existing, { endedAt: now(), status: "completed" }));
        return Promise.resolve(superjson.parse(existing.result!));
      }
      if (existing.status === "failed") {
        emitSpan(waitSpan(existing, { endedAt: now(), status: "failed", error: existing.error }));
        return Promise.reject(new WaitpointTimeoutError(existing.tokenId));
      }
      if (existing.resumeAt !== undefined && existing.resumeAt <= now()) {
        const err = new WaitpointTimeoutError(existing.tokenId);
        existing.status = "failed";
        existing.error = serializeError(err);
        persist(existing);
        emitSpan(waitSpan(existing, { endedAt: now(), status: "failed", error: existing.error }));
        return Promise.reject(err);
      }
      return stay(existing, () =>
        suspend({ type: "suspended", reason: "token", key, resumeAt: existing.resumeAt, runAttempts })
      );
    }
    const entry: MemoEntry = {
      key,
      id: stepId,
      kind: "token",
      seq: seqToRecord(mySeq),
      status: "pending",
      attempts: 0,
      tokenId: tokenOpts.id ?? key,
      resumeAt: tokenOpts.timeout !== undefined ? now() + parseDuration(tokenOpts.timeout) : undefined,
      createdAt: now(),
      bodyAttempt: runAttempts,
    };
    encountered.add(key);
    progressed = true;
    persist(entry);
    emitSpan(waitSpan(entry, {}));
    return stay(entry, () =>
      suspend({ type: "suspended", reason: "token", key, resumeAt: entry.resumeAt, runAttempts })
    );
  }

  /**
   * Create every child-completion token before the parent awaits a child. A
   * later child can then settle while the parent waits for an earlier sibling.
   * A sequence of -1 marks a token the task body has not awaited yet.
   */
  function preCreateChildToken(childRunId: RunId): void {
    const stepId = `$token:$child:${childRunId}`;
    const key = `${hashStepId(stepId)}#0`;
    if (entries.has(key)) return;
    const entry: MemoEntry = {
      key,
      id: stepId,
      kind: "token",
      seq: -1,
      status: "pending",
      attempts: 0,
      tokenId: `$child:${childRunId}`,
      createdAt: now(),
      bodyAttempt: runAttempts,
    };
    encountered.add(key);
    persist(entry);
    // The child span opens where the child was triggered, not where the parent
    // awaits it, so a batch shows every child starting together.
    emitSpan(waitSpan(entry, {}));
  }

  /**
   * Create the waitpoint a batch parks on, ahead of awaiting it. This is the
   * same pre-created-entry pattern single children use, and it is what makes a
   * batch that settles before its parent parks safe: the entry the batch
   * object completes already exists by the time the batch can finish.
   */
  function preCreateBatchToken(batchId: BatchId): void {
    const stepId = `$token:$batch:${batchId}`;
    const key = `${hashStepId(stepId)}#0`;
    if (entries.has(key)) return;
    const entry: MemoEntry = {
      key,
      id: stepId,
      kind: "token",
      seq: -1,
      status: "pending",
      attempts: 0,
      tokenId: `$batch:${batchId}`,
      createdAt: now(),
      bodyAttempt: runAttempts,
    };
    encountered.add(key);
    persist(entry);
    emitSpan(waitSpan(entry, {}));
  }

  /**
   * Create the children of one `triggerAndWait`. A single child is not a batch
   * and mints no batch id: it keeps the memoized spawn that hands the run ids
   * back and settles against its parent directly.
   */
  async function spawnMany(
    items: Array<{ taskId: string; payload: unknown }>
  ): Promise<RunId[]> {
    if (!opts.spawnChildren) {
      throw new EngineError(
        "triggerAndWait is unavailable because this execution host cannot enqueue child runs"
      );
    }
    const spawn = opts.spawnChildren;
    // The memo creates each child once across passes that find the spawn
    // recorded. A pass that does not, because the queue's reply was lost or
    // the run reset before the entry was written, runs the spawn again, and
    // the ids are derived so that it asks for the same children: their
    // `child:<runId>` key makes the repeat a read of the runs that exist.
    //
    // The key is read here and taken by `stepDo` in the same turn, so no
    // other operation can come between them and the ids name the entry that
    // records them. A host with no run identity is a unit test driving the
    // executor directly, which mints instead (see `sealBatch`).
    const runId = opts.runInfo?.id;
    const key = peekKey("$spawn");
    const memoized = await stepDo("$spawn", async () => {
      const generated =
        runId === undefined
          ? items.map(() => newRunId())
          : await Promise.all(items.map((item, i) => deriveChildRunId(runId, item.taskId, key, i)));
      await spawn(
        items.map((item, i) => ({
          childRunId: generated[i]!,
          taskId: item.taskId,
          payload: superjson.stringify(item.payload),
        }))
      );
      return { runIds: generated };
    });
    noteSpawn(memoized);
    const runIds = legacySpawn(memoized)?.runIds ?? [];
    for (const id of runIds) preCreateChildToken(id);
    return runIds;
  }

  /**
   * Remember the token unchanged code awaits as soon as this spawn returns,
   * so a pass that meets the spawn and not the token can say the await is
   * gone: a batch the run waited on that now fires and forgets, or a child
   * whose spawn now feeds something else. Recorded tokens only matter, and a
   * fire-and-forget batch never had one.
   */
  function noteSpawn(memoized: unknown): void {
    const legacy = legacySpawn(memoized);
    if (legacy) {
      if (legacy.runIds.length === 1) {
        spawnedWaits.add(`${hashStepId(`$token:$child:${legacy.runIds[0]}`)}#0`);
      }
      return;
    }
    const batchId = (memoized as { batchId?: unknown } | null)?.batchId;
    if (typeof batchId === "string") spawnedWaits.add(`${hashStepId(`$token:$batch:${batchId}`)}#0`);
  }

  async function triggerAndWait(taskId: string, payload: unknown): Promise<unknown> {
    const [childRunId] = await spawnMany([{ taskId, payload }]);
    // The child's terminal state completes this token (see run DO).
    return forToken({ id: `$child:${childRunId}` });
  }

  type BatchItem = { taskId: string; payload: unknown; options?: BatchMemberOptions };

  const encodeMembers = (items: BatchItem[]): BatchMemberSpec[] =>
    items.map((item) => ({
      taskId: item.taskId,
      payload: superjson.stringify(item.payload),
      options: item.options,
    }));

  /**
   * Read back a spawn memo an engine before storage v15 wrote: either the bare
   * array of run ids, or `{ batchId, runIds }`. A run holding one of those
   * keeps the child-per-waitpoint path it started on, because its children
   * were enqueued to settle against it and no batch object exists for them.
   */
  function legacySpawn(memoized: unknown): { batchId?: BatchId; runIds: RunId[] } | undefined {
    if (Array.isArray(memoized)) return { runIds: memoized as RunId[] };
    const record = memoized as { batchId?: BatchId; runIds?: unknown } | null;
    if (record && Array.isArray(record.runIds)) {
      return { batchId: record.batchId, runIds: record.runIds as RunId[] };
    }
    return undefined;
  }

  /** Stream one batch's members into its object and seal it, exactly once. */
  async function sealBatch(items: BatchItem[], waited: boolean): Promise<unknown> {
    // The id is derived from this run and the key this step is about to take,
    // read before the step consumes it. Every attempt of this one spawn
    // therefore names the same batch object: a first attempt whose seal landed
    // and whose response was lost is not orphaned, it is the batch the retry
    // finds and re-seals with the same total.
    //
    // A host with no run identity has no run to derive from. That is a unit
    // test driving the executor directly, where there is no batch object to
    // strand, so it mints instead.
    const runId = opts.runInfo?.id;
    const batchId =
      runId === undefined ? newBatchId() : await deriveBatchId(runId, peekKey("$spawn"));
    // The appends and the seal are the side effect the memo guards, so the
    // whole streaming sequence happens inside the step. The memo that survives
    // is a few dozen bytes at any batch size. The host hook is required only
    // when the step actually runs, so a run replaying a batch an older engine
    // already created never needs it.
    return stepDo("$spawn", async () => {
      const create = opts.createBatch;
      if (!create) {
        throw new EngineError(
          "batch triggers are unavailable because this execution host cannot create batches"
        );
      }
      await create({
        batchId,
        members: encodeMembers(items),
        waitToken: waited ? `$batch:${batchId}` : undefined,
      });
      return { batchId, total: items.length };
    });
  }

  async function readOutcomes(
    batchId: BatchId,
    query: BatchOutcomeQuery
  ): Promise<BatchOutcomePage<unknown>> {
    if (!opts.readBatchOutcomes) {
      throw new EngineError(
        "batch outcomes are unavailable because this execution host cannot read batches"
      );
    }
    const page = await opts.readBatchOutcomes(batchId, query);
    return {
      outcomes: page.outcomes.map((row) => decodeBatchOutcome(row, (json) => superjson.parse(json))),
      cursor: page.cursor,
    };
  }

  /**
   * Await the children of a batch an older engine spawned, one waitpoint each,
   * and report them in the shape a batch reports today. Nothing here reaches a
   * batch object, because that batch never had one.
   */
  async function legacyBatchWait(
    items: BatchItem[],
    spawned: { batchId?: BatchId; runIds: RunId[] }
  ): Promise<BatchRunResult<unknown>> {
    for (const id of spawned.runIds) preCreateChildToken(id);
    const results: ChildResult[] = [];
    for (const id of spawned.runIds) {
      results.push((await forToken({ id: `$child:${id}` })) as ChildResult);
    }
    const rows = results.map((result, ordinal) => ({
      ordinal,
      taskId: items[ordinal]?.taskId ?? "unknown",
      runId: spawned.runIds[ordinal],
      ...(result.ok
        ? { ok: true as const, output: result.output }
        : { ok: false as const, error: result.error }),
    }));
    const canceled = rows.filter((r) => !r.ok && r.error.name === "RunCanceled").length;
    const succeeded = rows.filter((r) => r.ok).length;
    return {
      batchId: spawned.batchId,
      total: rows.length,
      succeeded,
      failed: rows.length - succeeded - canceled,
      canceled,
      outcomes: async (query = {}) => {
        const from = query.cursor ?? 0;
        const limit = Math.min(Math.max(1, Math.floor(query.limit ?? 100)), 1_000);
        const page = rows.slice(from, from + limit);
        const next = from + page.length;
        return { outcomes: page, cursor: next < rows.length ? next : undefined };
      },
    };
  }

  async function batchTriggerAndWait(items: BatchItem[]): Promise<BatchRunResult<unknown>> {
    const memoized = await sealBatch(items, true);
    noteSpawn(memoized);
    const legacy = legacySpawn(memoized);
    if (legacy) return legacyBatchWait(items, legacy);
    const { batchId, total } = memoized as { batchId: BatchId; total: number };
    // Park on the batch, never on its members: one waitpoint, one wake.
    preCreateBatchToken(batchId);
    const totals = (await forToken({ id: `$batch:${batchId}` })) as {
      total?: number;
      succeeded?: number;
      failed?: number;
      canceled?: number;
    };
    return {
      batchId,
      total: totals.total ?? total,
      succeeded: totals.succeeded ?? 0,
      failed: totals.failed ?? 0,
      canceled: totals.canceled ?? 0,
      outcomes: (query = {}) => readOutcomes(batchId, query),
    };
  }

  async function batchTrigger(items: BatchItem[]): Promise<BatchTriggerResult> {
    const memoized = await sealBatch(items, false);
    noteSpawn(memoized);
    const legacy = legacySpawn(memoized);
    // A fire-and-forget batch is newer than every legacy memo shape, so this
    // only fires if a task body swapped one batch call for the other between
    // deploys. The already created children are reported rather than repeated.
    if (legacy) {
      return { batchId: legacy.batchId ?? newBatchId(), total: legacy.runIds.length };
    }
    return memoized as BatchTriggerResult;
  }

  /**
   * Name one trigger inside its scope: the caller's idempotency key, or the
   * payload's digest and the call's occurrence among the identical calls this
   * scope has made so far. `counts` belongs to the scope, and starts empty
   * with each execution of it (a pass of the body, an attempt of a step).
   *
   * Order plays no part. Concurrent branches can reach their triggers in any
   * order on any pass, and each call still finds the child that was started
   * for it; identical calls are interchangeable, so which of them takes which
   * occurrence does not matter. A call whose payload matches nothing recorded
   * is a new child: at worst a duplicate, never another call's child.
   */
  function triggerName(counts: Map<string, number>, taskId: string, identity: TriggerIdentity): string {
    if ("idempotencyKey" in identity && typeof identity.idempotencyKey === "string") {
      return `k:${digest128(identity.idempotencyKey)}`;
    }
    const payload = digest128((identity as { payload: string }).payload);
    const same = `${taskId}\n${payload}`;
    const n = counts.get(same) ?? 0;
    counts.set(same, n + 1);
    return `p:${payload}#${n}`;
  }

  /**
   * The trigger scope of one step attempt. Nothing is recorded, because the
   * step's result is the memo; every attempt of the step names its calls the
   * same way, so a retried step asks for the same children, whatever order
   * its own concurrent code reaches them in.
   */
  function stepTriggers(stepKey: string): RecordTrigger {
    const counts = new Map<string, number>();
    return (taskId, identity, start) => start(`${stepKey}/${triggerName(counts, taskId, identity)}`);
  }

  /** Trigger entries earlier passes recorded that this pass has not reached, per entry id. */
  const unclaimedTriggers = new Map<string, number>();
  for (const key of recorded) {
    const id = entries.get(key)?.id;
    if (id?.startsWith("$trigger:")) unclaimedTriggers.set(id, (unclaimedTriggers.get(id) ?? 0) + 1);
  }
  const bodyTriggerCounts = new Map<string, number>();
  const unmatchedWarned = new Set<string>();

  /**
   * Record a child the run body started with `trigger`, so a replay that
   * reaches the call returns the run the first pass started instead of
   * starting another.
   *
   * The entry is a completed `$trigger:<taskId>` step holding the run id,
   * keyed by the call's name (see `triggerName`). It is written after `start`
   * returns, so a pass that loses the reply, or a run reset before the write,
   * reaches the call again with nothing recorded. The child key is derived
   * from the same name either way, so that pass asks for the same run id and
   * the queue answers it with the run that exists.
   *
   * A trigger takes no position in the pass. Engines before this one did not
   * record triggers at all, so a run started on one has no entry where this
   * code now writes one, and a position taken here would move every step
   * after it and read as reordering. For the same reason it is not new work
   * (`progressed`), and the entry is stored as unordered, so its own place is
   * never judged either. It does not count as outstanding: nothing about the
   * other operations' positions depends on when its reply comes back. A
   * recorded entry no pass reaches is judged on the pass that completes,
   * like any unordered entry.
   *
   * A call made after the pass ended (a branch the body left running, or
   * code that runs after the body returned) still starts its child, the way
   * an unawaited trigger always has, but records nothing: the pass that owns
   * the memo is over. A later pass that makes the call derives the same id.
   */
  const recordTrigger: RecordTrigger = (taskId, identity, start) => {
    const name = triggerName(bodyTriggerCounts, taskId, identity);
    const stepId = `$trigger:${taskId}`;
    const key = `${stepId}/${name}`;
    const childKey = `body/${name}`;
    const existing = entries.get(key);
    if (existing?.status === "completed" && existing.result !== undefined) {
      if (!encountered.has(key)) {
        encountered.add(key);
        if (recorded.has(key)) unclaimedTriggers.set(stepId, (unclaimedTriggers.get(stepId) ?? 1) - 1);
      }
      return Promise.resolve(superjson.parse(existing.result) as TriggeredChild);
    }
    if (closed || done) return start(childKey);
    warnUnmatched(taskId, stepId);
    encountered.add(key);
    const createdAt = now();
    const position = seq;
    return start(childKey).then((child) => {
      if (!closed && !done) {
        persist({
          key,
          id: stepId,
          kind: "step",
          seq: UNORDERED_SEQ + position,
          status: "completed",
          attempts: 1,
          result: superjson.stringify({ runId: child.runId, deduplicated: child.deduplicated }),
          createdAt,
          bodyAttempt: runAttempts,
        });
      }
      return child;
    });
  };

  /**
   * Warn, once per task and pass, when a body trigger matches nothing
   * recorded while a trigger of the same task an earlier pass recorded is
   * still unreached. That is what a payload computed afresh on every pass
   * looks like (a time, a random value, an id made in the body): each pass
   * names a new call, and starts a new child. It is also what a pass that
   * reaches new triggers before recorded ones looks like, which is harmless,
   * and nothing at the time of the call tells the two apart, so this warns
   * and changes nothing. The pass that completes reports every entry no
   * pass reached as drift.
   */
  function warnUnmatched(taskId: string, stepId: string): void {
    const waiting = unclaimedTriggers.get(stepId) ?? 0;
    if (waiting <= 0 || unmatchedWarned.has(taskId)) return;
    unmatchedWarned.add(taskId);
    warn(
      `trigger of "${taskId}" matched no child an earlier pass started, while ${waiting} ` +
        `recorded trigger(s) of "${taskId}" have not been reached yet in this pass. A trigger ` +
        `without an idempotencyKey is identified by its payload, so a payload that changes between ` +
        `passes (a time, a random value, an id made in the task body) starts a new child on every ` +
        `pass. Compute such a value inside a step.do, or pass an idempotencyKey. If this pass only ` +
        `reached a new trigger before recorded ones, nothing is wrong.`
    );
  }

  async function* iterateSource(name: string, source: unknown): AsyncGenerator<unknown> {
    const s = source as
      | (AsyncIterable<unknown> & Iterable<unknown> & { getReader?: () => ReadableStreamDefaultReader })
      | null;
    if (s && typeof s[Symbol.asyncIterator] === "function") {
      yield* s;
      return;
    }
    if (s && typeof s.getReader === "function") {
      const reader = s.getReader();
      try {
        for (;;) {
          const { done: d, value } = await reader.read();
          if (d) return;
          yield value;
        }
      } finally {
        reader.releaseLock();
      }
      return;
    }
    if (s && typeof s[Symbol.iterator] === "function") {
      yield* s;
      return;
    }
    throw new EngineError(`stream("${name}") requires a ReadableStream, AsyncIterable, or Iterable`);
  }

  async function streamTo(name: string, source: unknown): Promise<number> {
    if (closedGuard(`stream("${name}")`)) return never();
    // Decode bytes incrementally because a character may span chunks. Keep
    // strings unchanged and encode other values as JSON.
    const decoder = new TextDecoder();
    let index = 0;
    const emit = (text: string): void => {
      if (text.length === 0) return;
      opts.emitStreamChunk?.(name, index, text);
      index += 1;
    };
    for await (const chunk of iterateSource(name, source)) {
      // Another branch may have suspended the pass during consumption. Stop
      // emitting. Replay will produce the complete chunk sequence.
      if (closed || done) return never();
      if (typeof chunk === "string") emit(chunk);
      else if (chunk instanceof Uint8Array) emit(decoder.decode(chunk, { stream: true }));
      else if (chunk instanceof ArrayBuffer) emit(decoder.decode(chunk, { stream: true }));
      else emit(JSON.stringify(chunk));
    }
    if (closed || done) return never();
    emit(decoder.decode()); // flush a trailing partial sequence, if any
    opts.emitStreamEnd?.(name, index);
    return index;
  }

  const logAt =
    (level: "debug" | "info" | "warn" | "error") =>
    (message: string, data?: Record<string, unknown>): void => {
      // Mirror each captured line to Workers Logs and `wrangler tail`.
      // eslint-disable-next-line no-console
      console[level === "debug" ? "log" : level](`[runmill] ${message}`, data ?? "");
      opts.emitLog?.(level, message, data !== undefined ? superjson.stringify(data) : undefined);
    };

  // Overlay this pass's writes on persisted metadata so `get` and `current`
  // match the state exposed after the pass.
  const metadataMirror = new Map<string, unknown>();
  for (const [key, valueJson] of Object.entries(opts.initialMetadata ?? {})) {
    try {
      metadataMirror.set(key, superjson.parse(valueJson));
    } catch {
      // Ignore an unreadable value so other metadata remains available.
    }
  }
  const metadataApi: TaskContext["metadata"] = {
    set: (key, value) => {
      metadataMirror.set(key, value);
      opts.metadataOp?.("set", key, superjson.stringify(value));
    },
    append: (key, value) => {
      // Append creates a list for a missing key, extends a list, or converts
      // an existing scalar into a two-item list.
      const existing = metadataMirror.get(key);
      const list = existing === undefined ? [] : Array.isArray(existing) ? [...existing] : [existing];
      list.push(value);
      metadataMirror.set(key, list);
      opts.metadataOp?.("append", key, superjson.stringify(value));
    },
    get: <T>(key: string) => metadataMirror.get(key) as T | undefined,
    current: () => Object.fromEntries(metadataMirror),
  };

  const info = opts.runInfo;
  const ctx: TaskContext<Env> = {
    step: { do: stepDo as TaskContext["step"]["do"] },
    wait: {
      for: (duration: DurationInput) => parkSleep("$sleep", () => now() + parseDuration(duration)),
      until: (date: Date) => parkSleep("$sleep", () => date.getTime()),
      forToken: forToken as TaskContext["wait"]["forToken"],
    },
    env: opts.env as Env,
    run: {
      id: info?.id ?? "local",
      taskId: info?.taskId ?? "unknown",
      queue: info?.queue ?? "unknown",
      attempt: runAttempts + 1,
      createdAt: new Date(info?.createdAt ?? now()),
      tags: info?.tags ?? [],
      idempotencyKey: info?.idempotencyKey,
      concurrencyKey: info?.concurrencyKey,
      rootId: info?.rootId,
    },
    environment: {
      name: info?.env ?? "local",
      isProduction: (info?.env ?? "local") === "production",
    },
    schedule: scheduleInfoOf(info?.schedule),
    logger: { debug: logAt("debug"), info: logAt("info"), warn: logAt("warn"), error: logAt("error") },
    signal: opts.signal,
    metadata: metadataApi,
    stream: streamTo as TaskContext["stream"],
    triggerAndWait: triggerAndWait as TaskContext["triggerAndWait"],
    batchTriggerAndWait: batchTriggerAndWait as TaskContext["batchTriggerAndWait"],
    batchTrigger: batchTrigger as TaskContext["batchTrigger"],
    recordTrigger,
  };

  const bodyP: Promise<ReplayOutcome> = (async () => {
    let payloadValue: P;
    try {
      payloadValue = superjson.parse(opts.payload) as P;
    } catch (err) {
      return {
        type: "failed" as const,
        error: serializeError(
          new EngineError(`payload failed to deserialize: ${err instanceof Error ? err.message : String(err)}`)
        ),
        aborted: false,
        runAttempts,
      };
    }
    try {
      const output = await opts.run(payloadValue, ctx);
      return { type: "completed" as const, output: superjson.stringify(output), runAttempts };
    } catch (err) {
      if (err instanceof AbortRunError) {
        return { type: "failed" as const, error: serializeError(err), aborted: true, runAttempts };
      }
      // Retrying these errors would produce the same result. Step and timeout
      // failures are memoized, and EngineError reports invalid engine usage.
      if (err instanceof StepError || err instanceof WaitpointTimeoutError || err instanceof EngineError) {
        return { type: "failed" as const, error: serializeError(err), aborted: false, runAttempts };
      }
      // A task body failure outside a step uses the task retry budget. The
      // caller persists runAttempts between passes.
      const attempts = runAttempts + 1;
      if (attempts >= taskRetry.maxAttempts) {
        return { type: "failed" as const, error: serializeError(err), aborted: false, runAttempts: attempts };
      }
      return {
        type: "suspended" as const,
        reason: "run-retry" as const,
        resumeAt: now() + backoffDelay(taskRetry, attempts),
        runAttempts: attempts,
        error: serializeError(err),
      };
    }
  })();

  const outcome = await Promise.race([bodyP, suspensionP]);
  done = true;

  if (outcome.type === "suspended" && outcome.reason !== "run-retry") {
    // If Promise.race lets the task body continue past a wait, give it a few
    // microtasks to settle before checking for a late result.
    for (let i = 0; i < 10; i++) await null;
    void bodyP.then(
      (late) => {
        if (late.type !== "suspended") {
          warn(
            `task body settled (${late.type}) after the run suspended. The result was ` +
              `discarded; this usually means a Promise.race outran a wait or step`
          );
        }
      },
      () => {}
    );
    for (let i = 0; i < 10; i++) await null;
  }

  if (outcome.type === "completed" || outcome.type === "failed") {
    for (const e of entries.values()) {
      if (e.status === "pending" && !encountered.has(e.key)) {
        warn(
          `run finished with unconsumed pending step "${e.id}" (${e.key}). ` +
            `A deploy may have removed the step, so the engine ignored its stored state.`
        );
      }
    }
  }

  const drift: ReplayDrift[] = [];
  if (reordered.keys.size > 0) {
    drift.push({ kind: "reordered", stepIds: reordered.ids, count: reordered.keys.size });
  }
  const missing = missingEntries(outcome);
  if (missing.length > 0) {
    const ids: string[] = [];
    for (const e of missing) {
      if (!ids.includes(e.id) && ids.length < MAX_DRIFT_STEP_IDS) ids.push(e.id);
    }
    warn(
      `replay drift: this pass moved on without reaching ${missing.length} recorded ` +
        `step(s) or wait(s) (${ids.map((id) => `"${id}"`).join(", ")}). The task's code ` +
        `no longer reaches them, usually because a deploy changed it under this run.`
    );
    drift.push({ kind: "missing", stepIds: ids, count: missing.length });
  }
  return drift.length > 0 ? { ...outcome, drift } : outcome;

  /**
   * Recorded entries this pass skipped, when the pass is in a position to
   * know it skipped them.
   *
   * Replay is deterministic, so a pass reaches every recorded entry before it
   * reaches the frontier: nothing new happens until the body has walked back
   * through everything earlier passes did. A pass that got past the frontier,
   * by doing new work or by completing, and still left recorded entries
   * behind took a path the recorded passes did not. That is the only
   * judgement made here, and these rules decide which passes and which
   * entries it covers:
   *
   * - Only entries the running body attempt recorded are judged, here and
   *   for order. A body attempt ends when the body throws outside a step,
   *   and the retry may take another path on purpose: it can branch on
   *   `ctx.run.attempt`, or skip the error handling the attempt before it
   *   ran. Entries an earlier attempt recorded keep their results, and are
   *   never evidence that the code changed. The cost is a blind spot: a step
   *   a deploy removed that only an earlier attempt recorded is not reported.
   * - A pass that ended because the body threw, whether it retries the body
   *   or fails the run, is not judged. The body stopped where the error took
   *   it, and code that catches an error and does something new about it
   *   before rethrowing is not a change of shape. A step a deploy removed
   *   ahead of recorded work still shows on such a pass, as a reorder: order
   *   is judged entry by entry as the pass meets them.
   * - A pass that parks on, or retries, a wait or step it already recorded is
   *   still behind the frontier. Whatever it has not reached yet, it reaches
   *   on a later pass.
   * - A detach is a host asking the pass to stop, not the body deciding to.
   * - Concurrent branches do not reach the frontier together. A pass that
   *   parked while the engine turned away another branch's next operation
   *   may have left that branch short of entries it records on every pass.
   * - An entry recorded while the body ran operations concurrently belongs
   *   to a branch, and a pass that parks can end while that branch is still
   *   on its way there. The branch may be inside something the engine cannot
   *   see, such as a `fetch` outside a step, so there is no call to turn
   *   away and the pass can look sequential. Only the pass that completes has
   *   seen every branch through, so only it judges those entries.
   *
   * Child-completion and batch tokens are created as a side effect of the
   * `$spawn` step that starts the children, not by a call in the body, and a
   * legacy batch awaits its children one by one across passes. They are
   * judged only when this pass met the spawn and unchanged code would have
   * awaited the token right after it, on a pass with a single chain of
   * operations. Otherwise the `$spawn` entry stands for them.
   */
  function missingEntries(o: ReplayOutcome): MemoEntry[] {
    if (o.type === "failed") return [];
    if (o.type === "suspended" && (o.reason === "run-retry" || o.reason === "detach")) return [];
    if (o.type === "suspended" && (!progressed || cutOff)) return [];
    const out: MemoEntry[] = [];
    for (const key of recorded) {
      if (encountered.has(key)) continue;
      const e = entries.get(key);
      if (e === undefined || !ofThisAttempt(e)) continue;
      if (o.type !== "completed" && e.seq >= UNORDERED_SEQ) continue;
      if (isSpawnedWait(e) && (concurrent || cutOff || !spawnedWaits.has(key))) continue;
      out.push(e);
    }
    return out;
  }
}

/** A token the engine creates for a child run or a batch, rather than one the body awaited by name. */
function isSpawnedWait(entry: MemoEntry): boolean {
  return (
    entry.kind === "token" &&
    (entry.id.startsWith("$token:$child:") || entry.id.startsWith("$token:$batch:"))
  );
}

/**
 * `ctx.schedule` from the tick a pass was given. Anything that is not a
 * well-formed tick reads as no schedule, so a malformed field from a
 * mismatched engine or app can never fail a run.
 */
function scheduleInfoOf(tick: ScheduleTickInfo | undefined): ScheduleInfo | undefined {
  if (tick === undefined || tick === null || typeof tick !== "object") return undefined;
  if (typeof tick.id !== "string" || typeof tick.scheduledAt !== "number") return undefined;
  return {
    id: tick.id,
    externalId: typeof tick.externalId === "string" ? tick.externalId : undefined,
    scheduledAt: new Date(tick.scheduledAt),
    lastScheduledAt:
      typeof tick.lastScheduledAt === "number" ? new Date(tick.lastScheduledAt) : undefined,
    timezone: typeof tick.timezone === "string" ? tick.timezone : undefined,
  };
}
