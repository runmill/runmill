/**
 * Create recurring runs at runtime for an existing task. Runmill scopes
 * `externalId` by task and environment. Creating the same ID again updates
 * the schedule. Each tick enqueues the stored payload.
 */
import superjson from "superjson";
import {
  parseDuration,
  retryDOCall,
  scheduleDOName,
  type DurationInput,
  type ScheduleState,
} from "@runmill/engine";
import { ambientContext } from "./context";
import { resolveEnvInfo } from "./env";
import { sdkConfig } from "./config";
import { queueNameOf } from "./queue";
import type { TaskHandle } from "./task";

export interface DynamicScheduleOptions<P> {
  /** Application-defined ID used to create or update this schedule. */
  externalId: string;
  cron?: string;
  /** Run interval. Pass either `cron` or `every`, but not both. */
  every?: DurationInput;
  timezone?: string;
  /** Payload passed to the task on each tick. */
  payload: P;
  /** Worker bindings to use when called outside `withRunmill`. */
  env?: unknown;
}

export interface DynamicSchedule {
  externalId: string;
  taskId: string;
  active: boolean;
  cron?: string;
  everyMs?: number;
  timezone?: string;
  nextRunAt?: Date;
}

interface DynScheduleStub {
  configureSchedule(args: {
    env: string;
    key: string;
    taskId: string;
    queue: string;
    cron?: string;
    everyMs?: number;
    timezone?: string;
    active: boolean;
    payloadJson?: string;
  }): Promise<ScheduleState>;
  scheduleState(): Promise<ScheduleState>;
  deleteSchedule(): Promise<boolean>;
}

/** Separate dynamic schedule keys from static schedule task IDs. */
const keyOf = (taskId: string, externalId: string) => `${taskId}::${externalId}`;

function resolveTarget(env?: unknown): { envName: string; ns: DurableObjectNamespace } {
  const vars = (env ?? ambientContext()?.env) as Record<string, unknown> | undefined;
  if (!vars) {
    throw new Error(
      "schedules: no ambient runmill context and no { env } option. " +
        "Wrap your handler in withRunmill(env, ctx, ...) or pass { env }."
    );
  }
  const binding = sdkConfig().binding;
  const ns = vars[binding] as DurableObjectNamespace | undefined;
  if (!ns) throw new Error(`missing DO namespace binding "${binding}"`);
  return { envName: resolveEnvInfo(vars).name, ns };
}

function toInfo(externalId: string, taskId: string, state: ScheduleState): DynamicSchedule {
  return {
    externalId,
    taskId,
    active: state.active,
    cron: state.cron,
    everyMs: state.everyMs,
    timezone: state.timezone,
    nextRunAt: state.nextTick !== undefined ? new Date(state.nextTick) : undefined,
  };
}

export const schedules = {
  async create<P>(
    handle: TaskHandle<P, unknown>,
    opts: DynamicScheduleOptions<P>
  ): Promise<DynamicSchedule> {
    if ((opts.cron === undefined) === (opts.every === undefined)) {
      throw new Error(`schedules.create("${handle.id}"): pass exactly one of cron or every`);
    }
    const { envName, ns } = resolveTarget(opts.env);
    const state = await retryDOCall(() => {
      const stub = ns.get(
        ns.idFromName(scheduleDOName(envName, keyOf(handle.id, opts.externalId)))
      ) as unknown as DynScheduleStub;
      return stub.configureSchedule({
        env: envName,
        key: keyOf(handle.id, opts.externalId),
        taskId: handle.id,
        queue: queueNameOf(handle.def.queue, handle.id),
        cron: opts.cron,
        everyMs: opts.every !== undefined ? parseDuration(opts.every) : undefined,
        timezone: opts.timezone,
        active: true,
        payloadJson: superjson.stringify(opts.payload),
      });
    });
    return toInfo(opts.externalId, handle.id, state);
  },

  async get(
    handle: TaskHandle<never, unknown> | TaskHandle<any, any>,
    opts: { externalId: string; env?: unknown }
  ): Promise<DynamicSchedule | undefined> {
    const { envName, ns } = resolveTarget(opts.env);
    try {
      const state = await retryDOCall(() => {
        const stub = ns.get(
          ns.idFromName(scheduleDOName(envName, keyOf(handle.id, opts.externalId)))
        ) as unknown as DynScheduleStub;
        return stub.scheduleState();
      });
      // Deleted and unconfigured schedules have no task ID.
      if (state.taskId === undefined) return undefined;
      return toInfo(opts.externalId, handle.id, state);
    } catch (err) {
      if (err instanceof Error && err.message.includes("not initialized")) return undefined;
      throw err;
    }
  },

  async delete(
    handle: TaskHandle<never, unknown> | TaskHandle<any, any>,
    opts: { externalId: string; env?: unknown }
  ): Promise<boolean> {
    const { envName, ns } = resolveTarget(opts.env);
    try {
      return await retryDOCall(() => {
        const stub = ns.get(
          ns.idFromName(scheduleDOName(envName, keyOf(handle.id, opts.externalId)))
        ) as unknown as DynScheduleStub;
        return stub.deleteSchedule();
      });
    } catch (err) {
      if (err instanceof Error && err.message.includes("not initialized")) return false;
      throw err;
    }
  },
};
