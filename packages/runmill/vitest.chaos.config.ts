import { defineWorkersConfig } from "@cloudflare/vitest-pool-workers/config";

/**
 * Chaos campaigns. Separate from the default suite on purpose: the campaigns
 * take minutes, they push far more work through the engine than any unit test,
 * and they bring their own Worker fixture. `bun run test` never collects them,
 * because its config includes only `test/**` and this file lives outside it.
 *
 * Scale a campaign from the shell. The config runs in Node, so it reads the
 * environment here and hands the values to the Worker as bindings, which is
 * the only way a test running inside workerd can see them.
 *
 *   bun run test:chaos
 *   CHAOS_EPISODES=24 CHAOS_RATES=0.02,0.05,0.1,0.2 bun run test:chaos
 *   CHAOS_SEEDS=90210 bun run test:chaos
 */
const chaosEnv = {
  CHAOS_EPISODES: process.env.CHAOS_EPISODES ?? "",
  CHAOS_SEEDS: process.env.CHAOS_SEEDS ?? "",
  CHAOS_RATES: process.env.CHAOS_RATES ?? "",
  CHAOS_STEPS: process.env.CHAOS_STEPS ?? "",
  CHAOS_SCALE: process.env.CHAOS_SCALE ?? "",
};

export default defineWorkersConfig({
  test: {
    // An episode is a workload plus a drain window plus a full invariant
    // sweep. Each test here holds many of those, so the per-test budget is
    // minutes rather than the suite's seconds. Individual tests narrow it.
    testTimeout: 900_000,
    hookTimeout: 120_000,
    include: ["chaos/**/*.chaos.ts"],
    fileParallelism: false,
    poolOptions: {
      workers: {
        main: "./chaos/worker.ts",
        singleWorker: true,
        isolatedStorage: false,
        miniflare: {
          compatibilityDate: "2025-08-01",
          compatibilityFlags: ["nodejs_compat"],
          durableObjects: {
            RUNMILL: { className: "Runmill", useSQLite: true },
          },
          bindings: {
            RUNMILL_ENV: "chaos",
            RUNMILL_API_KEY: "rm_chaos_key",
            ...chaosEnv,
          },
        },
      },
    },
  },
});
