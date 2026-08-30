/**
 * Resolve the Runmill environment name. `RUNMILL_ENV` takes precedence over
 * `WORKERS_CI_BRANCH`, which Cloudflare Workers Builds provides. The fallback
 * is `"production"`.
 */
import { sdkConfig } from "./config";
import { ambientContext } from "./context";

export interface EnvInfo<Vars = Record<string, unknown>> {
  name: string;
  isProduction: boolean;
  vars: Vars;
}

export function resolveEnvInfo<Vars extends Record<string, unknown>>(vars: Vars): EnvInfo<Vars> {
  const name =
    (typeof vars.RUNMILL_ENV === "string" && vars.RUNMILL_ENV) ||
    (typeof vars.WORKERS_CI_BRANCH === "string" && vars.WORKERS_CI_BRANCH) ||
    "production";
  return { name, isProduction: name === "production", vars };
}

/**
 * Environment name and Durable Object namespace for a direct engine call.
 * Bindings come from the argument or from the surrounding `withRunmill`.
 */
export function resolveTarget(
  env: unknown,
  caller: string
): { envName: string; ns: DurableObjectNamespace } {
  const vars = (env ?? ambientContext()?.env) as Record<string, unknown> | undefined;
  if (!vars) {
    throw new Error(
      `${caller}: no ambient runmill context and no { env } option. ` +
        "Wrap your handler in withRunmill(env, ctx, ...) or pass { env }."
    );
  }
  const binding = sdkConfig().binding;
  const ns = vars[binding] as DurableObjectNamespace | undefined;
  if (!ns) throw new Error(`missing DO namespace binding "${binding}"`);
  return { envName: resolveEnvInfo(vars).name, ns };
}
