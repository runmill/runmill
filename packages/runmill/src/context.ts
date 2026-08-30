/// <reference path="./types/node-async-hooks.d.ts" />
import { AsyncLocalStorage } from "node:async_hooks";
import type { TaskContext } from "@runmill/engine";

/**
 * Worker bindings and `waitUntil` for task handles called inside
 * `withRunmill`. This uses AsyncLocalStorage and requires `nodejs_compat`.
 */
export interface AmbientContext {
  env: Record<string, unknown>;
  waitUntil?: (promise: Promise<unknown>) => void;
}

const als = new AsyncLocalStorage<AmbientContext>();

export function withRunmill<T>(
  env: unknown,
  executionCtx: { waitUntil(promise: Promise<unknown>): void } | undefined,
  fn: () => T
): T {
  return als.run(
    {
      env: env as Record<string, unknown>,
      waitUntil: executionCtx ? executionCtx.waitUntil.bind(executionCtx) : undefined,
    },
    fn
  );
}

export function ambientContext(): AmbientContext | undefined {
  return als.getStore();
}

/**
 * The `TaskContext` for the task body currently executing in a run Durable
 * Object. Task handles use it to implement `triggerAndWait` without an
 * explicit context argument.
 */
const taskAls = new AsyncLocalStorage<TaskContext>();

export function withTaskContext<T>(ctx: TaskContext, fn: () => T): T {
  return taskAls.run(ctx, fn);
}

export function currentTaskContext(): TaskContext | undefined {
  return taskAls.getStore();
}
