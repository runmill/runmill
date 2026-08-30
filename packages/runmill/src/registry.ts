import type { TaskHandle } from "./task";

/**
 * Module-level task registry populated by `createRunmill`. The HTTP handler
 * uses it to resolve task IDs, so the config must include every task that an
 * API caller may trigger.
 */
const tasks = new Map<string, TaskHandle<any, any>>();

export function registerTasks(handles: Array<TaskHandle<any, any>>): void {
  for (const handle of handles) tasks.set(handle.id, handle);
}

export function getRegisteredTask(id: string): TaskHandle<any, any> | undefined {
  return tasks.get(id);
}

/** Return all registered task handles. */
export function allRegisteredTasks(): Array<TaskHandle<any, any>> {
  return [...tasks.values()];
}
