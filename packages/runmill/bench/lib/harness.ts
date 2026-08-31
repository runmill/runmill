/**
 * Shared setup for every bench driver: where the Worker is, how to
 * authenticate, where artifacts land, and how progress is printed.
 *
 * The API key is read from a file outside the repository and is never printed,
 * never written into an artifact, and never placed in a URL. Artifacts go to
 * /tmp for the same reason the durability harness put state there: a
 * benchmark's output is not source, and a driver that writes into the tree it
 * is measuring eventually commits something it should not.
 */
import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { BenchApi } from "./api";

export const DEFAULT_ORIGIN = "https://runmill-bench.landamendy.workers.dev";
export const KEY_PATH = "/tmp/runmill-bench-key.txt";
export const ARTIFACTS = "/tmp/runmill-bench";

export interface Harness {
  api: BenchApi;
  origin: string;
  out: string;
  log: (msg: string) => void;
  save: (name: string, value: unknown) => void;
}

export function harness(scenario: string): Harness {
  const origin = process.env.RUNMILL_BENCH_URL ?? DEFAULT_ORIGIN;
  const keyPath = process.env.RUNMILL_BENCH_KEY_FILE ?? KEY_PATH;
  let apiKey: string;
  try {
    apiKey = readFileSync(keyPath, "utf8").trim();
  } catch {
    throw new Error(
      `no API key at ${keyPath}. Generate one and set it with \`wrangler secret put RUNMILL_API_KEY\`.`
    );
  }
  if (apiKey.length === 0) throw new Error(`API key file ${keyPath} is empty`);

  const out = `${ARTIFACTS}/${scenario}`;
  mkdirSync(out, { recursive: true });
  const logPath = `${out}/driver.log`;
  writeFileSync(logPath, `# ${scenario} ${new Date().toISOString()} ${origin}\n`);

  const log = (msg: string): void => {
    const line = `[${new Date().toISOString().slice(11, 23)}] ${msg}`;
    console.log(line);
    appendFileSync(logPath, `${line}\n`);
  };

  const save = (name: string, value: unknown): void => {
    writeFileSync(`${out}/${name}`, JSON.stringify(value, null, 2));
  };

  return { api: new BenchApi(origin, apiKey), origin, out, log, save };
}

/** Every error the client classified, sorted by how often it happened. */
export function errorTally(api: BenchApi): Array<{ kind: string; count: number }> {
  return [...api.errors.entries()]
    .map(([kind, count]) => ({ kind, count }))
    .sort((a, b) => b.count - a.count);
}
