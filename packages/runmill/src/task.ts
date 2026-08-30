import superjson from "superjson";
import { type RunId,
  parseDuration,
  queueDOName,
  queueShardKey,
  retryDOCall,
  runDOName,
  isRunId,
  newRunId,
  shardIndexFor,
  type BatchMemberOptions,
  type DurationInput,
  type RetryOptions,
  type RunSnapshot,
  type TaskContext,
} from "@runmill/engine";
import { ambientContext, currentTaskContext } from "./context";
import { resolveEnvInfo, type EnvInfo } from "./env";
import { sdkConfig } from "./config";
import { mintPublicToken, publicToken, signingSecretOrFallback } from "./public-tokens";
import { QueueHandle, queueNameOf, queueShardsOf, type QueueInput } from "./queue";
import type { StandardSchemaV1 } from "./types/standard-schema";

export class TaskDisabledError extends Error {
  override readonly name = "TaskDisabledError";
}

export class RunFailedError extends Error {
  override readonly name = "RunFailedError";
  constructor(
    readonly runId: RunId,
    readonly errorName: string,
    message: string
  ) {
    super(`run ${runId} failed (${errorName}): ${message}`);
  }
}

export interface TaskDef<P, O, Id extends string = string> {
  id: Id;
  /**
   * Queue used for dispatch. Accepts a `queue()` handle, a configured queue
   * name, or an inline definition. Defaults to a queue named after the task.
   */
  queue?: QueueInput;
  retry?: RetryOptions;
  /**
   * Standard Schema v1 payload validator, such as Zod, Valibot, or ArkType.
   * Runmill validates every trigger and passes the parsed output to `run`.
   */
  schema?: StandardSchemaV1<any, P>;
  /**
   * Controls whether the task accepts triggers in an environment. Disabled
   * tasks remain registered but reject triggers unless `force` is true.
   */
  enabled?: (env: EnvInfo) => boolean;
  run: (payload: P, ctx: TaskContext) => O | Promise<O>;
}

export class PayloadValidationError extends Error {
  override readonly name = "PayloadValidationError";
  constructor(
    taskId: string,
    readonly issues: ReadonlyArray<StandardSchemaV1.Issue>
  ) {
    super(
      `invalid payload for task "${taskId}": ` +
        issues
          .map((issue) => {
            const path = (issue.path ?? [])
              .map((seg) => String(typeof seg === "object" && seg !== null && "key" in seg ? seg.key : seg))
              .join(".");
            return path ? `${path}: ${issue.message}` : issue.message;
          })
          .join("; ")
    );
  }
}

/**
 * Validate a payload against a task's schema, the way `trigger` does. The
 * replay route reuses it so an overridden payload is rejected with the same
 * `PayloadValidationError` and the same issue list.
 */
export async function parseTaskPayload<P>(
  schema: StandardSchemaV1<any, P>,
  payload: unknown,
  taskId: string
): Promise<P> {
  return parsePayload(schema, payload, taskId);
}

async function parsePayload<P>(
  schema: StandardSchemaV1<any, P>,
  payload: unknown,
  taskId: string
): Promise<P> {
  let result = schema["~standard"].validate(payload);
  if (result instanceof Promise) result = await result;
  if (result.issues) throw new PayloadValidationError(taskId, result.issues);
  return result.value;
}

/**
 * Argument tuple shared by `trigger`, `triggerAndWait`, and `with`. Tasks
 * with a `void` payload may omit the payload argument.
 */
export type PayloadArgs<P, Rest extends unknown[] = []> = P extends void
  ? [payload?: P, ...rest: Rest]
  : [payload: P, ...rest: Rest];

export interface TriggerOptions {
  /** Worker bindings to use when called outside `withRunmill`. */
  env?: unknown;
  delay?: DurationInput;
  /**
   * Deduplicate within a task and environment. Reusing an active key returns
   * the original run with `deduplicated` set to true. Failed runs release
   * their key.
   */
  idempotencyKey?: string;
  /** Labels used for filtering and subscriptions. A run accepts at most 10. */
  tags?: string[];
  /**
   * Fairness lane on the queue. Runs that share a key share one concurrency
   * budget, and every distinct key gets the queue's full limit. Runs without a
   * key share one default lane. Up to 128 characters.
   */
  concurrencyKey?: string;
  /**
   * Override the task's queue. The queue must be registered in
   * `createRunmill`. Unknown names throw `EngineQueueUnknownError`.
   */
  queue?: string | QueueHandle;
  /**
   * Lifetime of the automatic `handle.publicAccessToken`. Defaults to
   * `"15m"`. Open-mode deployments also return a token but do not require it.
   */
  publicTokenExpiresIn?: DurationInput;
  /** Allow this trigger even when the task's `enabled` predicate returns false. */
  force?: boolean;
}

interface QueueStub {
  enqueue(item: {
    env: string;
    queue: string;
    taskId: string;
    payload: string;
    runId?: RunId;
    delay?: number;
    idempotencyKey?: string;
    tags?: string[];
    concurrencyKey?: string;
    parentRunId?: RunId;
    rootRunId?: RunId;
  }): Promise<{ runId: RunId; deduplicated: boolean }>;
}

interface RunStub {
  getState(): Promise<RunSnapshot>;
}

export class RunHandle<O = unknown> {
  constructor(
    private readonly ns: DurableObjectNamespace,
    private readonly envName: string,
    readonly runId: RunId,
    readonly taskId: string,
    readonly deduplicated: boolean,
    private readonly vars: Record<string, unknown>,
    /**
     * JWT that grants read access to this run. In keyless non-production
     * deployments, Runmill still returns a token but does not require it.
     */
    readonly publicAccessToken: string
  ) {}

  #stub(): RunStub {
    return this.ns.get(this.ns.idFromName(runDOName(this.envName, this.runId))) as unknown as RunStub;
  }

  /**
   * Mint a JWT that grants read access to this run. Return it with `runId`
   * when a browser needs to subscribe through `runmill/react`.
   */
  async publicToken(opts: { expiresIn?: DurationInput } = {}): Promise<string> {
    return publicToken({ run: this.runId }, { expiresIn: opts.expiresIn, env: this.vars });
  }

  async state(): Promise<RunSnapshot> {
    return this.#stub().getState();
  }

  /**
   * Poll every 25 milliseconds until the run completes, fails, or is canceled.
   * The default timeout is 30 seconds. Throws `RunFailedError` for a failed or
   * canceled run and `Error` on timeout.
   */
  async result(opts: { timeoutMs?: number } = {}): Promise<O> {
    const deadline = Date.now() + (opts.timeoutMs ?? 30_000);
    for (;;) {
      let snap: RunSnapshot | undefined;
      try {
        snap = await this.state();
      } catch {
        // A queued run may not have Durable Object state yet.
      }
      if (snap?.status === "completed") {
        return superjson.parse(snap.output!) as O;
      }
      if (snap?.status === "failed" || snap?.status === "canceled") {
        throw new RunFailedError(this.runId, snap.error?.name ?? "Error", snap.error?.message ?? "unknown");
      }
      if (Date.now() > deadline) {
        throw new Error(`run ${this.runId} did not settle in time (status: ${snap?.status ?? "unknown"})`);
      }
      await new Promise((r) => setTimeout(r, 25));
    }
  }
}

export type ChildOutcome<O> =
  | { ok: true; output: O }
  | { ok: false; error: { name: string; message: string } };

/** A task and payload bound by `task.with(payload)` for batch execution. */
export interface BoundInvocation<P, O> {
  taskId: string;
  payload: P;
  /** Per-member trigger options, when the binding set any. */
  options?: BatchMemberOptions;
  /** Type-only field used to infer batch output. */
  __output?: O;
}

export class TaskHandle<P, O, Id extends string = string> {
  constructor(readonly def: TaskDef<P, O, Id>) {}

  get id(): Id {
    return this.def.id;
  }

  /**
   * Start this task as a child of the current run and wait for it to finish.
   * A failed child returns `{ ok: false }` instead of throwing. The parent
   * releases its queue slot while waiting, so parent and child may share a
   * queue with a low concurrency limit.
   */
  async triggerAndWait(...args: PayloadArgs<P>): Promise<ChildOutcome<O>> {
    const rawPayload = args[0] as P;
    const ctx = currentTaskContext();
    if (!ctx) {
      throw new Error(
        `${this.id}.triggerAndWait() must be called from inside a running task; ` +
          `use trigger() from app code`
      );
    }
    const payload = this.def.schema
      ? await parsePayload(this.def.schema, rawPayload, this.id)
      : rawPayload;
    return (await ctx.triggerAndWait(this.id, payload)) as ChildOutcome<O>;
  }

  /**
   * Bind a payload for `batch.trigger([...])` and `batch.triggerAndWait`. The
   * optional second argument carries this member's own tags, delay, priority,
   * or concurrency key; without it the member takes the task's defaults.
   */
  with(...args: PayloadArgs<P, [opts?: BatchMemberOptions]>): BoundInvocation<P, O> {
    const [payload, opts] = args as [P, BatchMemberOptions?];
    return { taskId: this.id, payload, options: opts };
  }

  async trigger(...args: PayloadArgs<P, [opts?: TriggerOptions]>): Promise<RunHandle<O>> {
    const [rawPayload, opts = {}] = args as [P, TriggerOptions?];
    const ambient = ambientContext();
    // A trigger from inside a task body names its run as the parent, so the
    // run detail view can list children it never waits for. The engine records
    // the link; nothing about dispatch changes. The parent's own root travels
    // with it, because the child cannot read it back without a sub-request.
    const parentContext = currentTaskContext();
    const parentRunId = parentContext?.run.id;
    const parentRootId = parentContext?.run.rootId;
    const vars = (opts.env ?? ambient?.env) as Record<string, unknown> | undefined;
    if (!vars) {
      throw new Error(
        `cannot trigger "${this.id}": no ambient runmill context and no { env } option. ` +
          `Wrap your handler in withRunmill(env, ctx, ...) or pass { env }.`
      );
    }
    const payload = this.def.schema ? await parsePayload(this.def.schema, rawPayload, this.id) : rawPayload;
    const envInfo = resolveEnvInfo(vars);
    if (this.def.enabled && !this.def.enabled(envInfo) && !opts.force) {
      throw new TaskDisabledError(
        `task "${this.id}" is disabled in environment "${envInfo.name}" (pass { force: true } to override)`
      );
    }
    const binding = sdkConfig().binding;
    const ns = vars[binding] as DurableObjectNamespace | undefined;
    if (!ns) {
      throw new Error(`missing DO namespace binding "${binding}". Check the Wrangler config`);
    }
    const queue = resolveTriggerQueue(opts.queue, this.def, this.id);
    // Generate the run ID before enqueueing so a retry after a Durable Object
    // reset cannot create a second run.
    const mintedRunId = newRunId();
    // Shard routing. The same concurrencyKey always lands on the same shard, so
    // a lane never spans shards and lane fairness stays global. The same
    // idempotencyKey always lands on the same shard, so deduplication keeps
    // working against that shard's own key table. Runs with neither route by
    // run id, which spreads them evenly.
    const ownQueue = queueNameOf(this.def.queue, this.id);
    const shardKey = queueShardKey(
      queue,
      shardIndexFor(
        opts.concurrencyKey ?? opts.idempotencyKey ?? mintedRunId,
        queueShardsOf(queue, queue === ownQueue ? this.def.queue : undefined)
      )
    );
    const enqueued = retryDOCall(() => {
      const stub = ns.get(
        ns.idFromName(queueDOName(envInfo.name, shardKey))
      ) as unknown as QueueStub;
      return stub.enqueue({
        env: envInfo.name,
        queue: shardKey,
        taskId: this.id,
        payload: superjson.stringify(payload),
        runId: mintedRunId,
        delay: opts.delay !== undefined ? parseDuration(opts.delay) : undefined,
        idempotencyKey: opts.idempotencyKey,
        tags: opts.tags,
        concurrencyKey: opts.concurrencyKey,
        parentRunId: parentRunId !== undefined && isRunId(parentRunId) ? parentRunId : undefined,
        rootRunId: parentRootId !== undefined && isRunId(parentRootId) ? parentRootId : undefined,
      });
    });
    // Register enqueueing with waitUntil so an unawaited trigger may finish
    // after the request handler returns.
    ambient?.waitUntil?.(enqueued.catch(() => {}));
    const { runId, deduplicated } = await enqueued;
    // Always return a string token. Keyless open mode uses a fallback value
    // that the authenticated handler never accepts.
    const publicAccessToken = await mintPublicToken(
      { run: runId },
      { secret: signingSecretOrFallback(vars), env: envInfo.name, expiresIn: opts.publicTokenExpiresIn }
    );
    return new RunHandle<O>(ns, envInfo.name, runId, this.id, deduplicated, vars, publicAccessToken);
  }
}

/* eslint-disable @typescript-eslint/no-explicit-any */
/**
 * Payload accepted by a task handle, as in `PayloadOf<typeof sendReceipt>`.
 * A schema task resolves to the schema's input type, matching what `trigger`
 * accepts before defaults and transforms apply.
 */
export type PayloadOf<T> = T extends TaskHandle<infer P, any> ? P : unknown;

/** Output returned by a task handle, as in `OutputOf<typeof sendReceipt>`. */
export type OutputOf<T> = T extends TaskHandle<any, infer O> ? O : unknown;
/* eslint-enable @typescript-eslint/no-explicit-any */

/**
 * A trigger-time queue override must reference a queue the deploy configured
 * so a typo cannot route work through a new queue.
 */
function resolveTriggerQueue(
  override: string | QueueHandle | undefined,
  def: TaskDef<any, any, string>,
  taskId: string
): string {
  if (override === undefined) return queueNameOf(def.queue, taskId);
  const name = typeof override === "string" ? override : override.name;
  if (!sdkConfig().queues.includes(name)) {
    throw new EngineQueueUnknownError(taskId, name);
  }
  return name;
}

export class EngineQueueUnknownError extends Error {
  override readonly name = "EngineQueueUnknownError";
  constructor(taskId: string, queueName: string) {
    super(
      `cannot trigger "${taskId}" on queue "${queueName}": not a configured queue. ` +
        `Define it with queue({ name: "${queueName}" }) on a task, or in createRunmill({ queues }).`
    );
  }
}

// `const Id` preserves the literal task ID so `runmill/client` can check
// `client.trigger("send-receipt", ...)` from a type-only task import.
//
// With `schema`, triggers accept its input type and the task body receives
// its output type after defaults and transforms.
export function task<S extends StandardSchemaV1<any, any>, O = unknown, const Id extends string = string>(
  def: Omit<TaskDef<StandardSchemaV1.InferOutput<S>, O, Id>, "schema"> & { schema: S }
): TaskHandle<StandardSchemaV1.InferInput<S>, O, Id>;
export function task<P = void, O = unknown, const Id extends string = string>(
  def: TaskDef<P, O, Id>
): TaskHandle<P, O, Id>;
export function task(def: TaskDef<any, any, string>): TaskHandle<any, any, string> {
  return new TaskHandle(def);
}
