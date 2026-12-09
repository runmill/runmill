/**
 * The pre-deploy check: which tasks have runs in flight with recorded steps,
 * the runs a change to the task's body can break. It reads the run index
 * through the live-run directory and never opens a run object.
 */
import { preflightRuns, type PreflightReport } from "@runmill/engine";
import { resolveTarget } from "./env";

export type { PreflightReport, PreflightTask } from "@runmill/engine";

export interface PreflightOptions {
  /**
   * Only these task ids. Omit to report every task with a run in flight. A
   * deploy pipeline that knows which tasks a change touched passes those.
   */
  tasks?: string[];
  /** Worker bindings to use when called outside `withRunmill`. */
  env?: unknown;
}

/**
 * Count the runs in flight per task, by the code version they last ran on,
 * with how many already drifted and when the longest timed wait resumes.
 *
 * One call reads the environment's live-run directory and then each index
 * object that holds a run that has not settled, and nothing else. Runs that
 * never started a pass are counted apart, under `notStarted`: they have
 * nothing recorded, so any version of the task body is safe for them.
 */
export async function preflight(opts: PreflightOptions = {}): Promise<PreflightReport> {
  const { envName, ns } = resolveTarget(opts.env, "preflight");
  return preflightRuns(ns, { env: envName, taskIds: opts.tasks });
}
