/**
 * Reading the Durable Object state directory straight off disk.
 *
 * Two campaigns need evidence the HTTP API cannot give. The upgrade campaign
 * has to show that an object written by the old engine really was migrated in
 * place rather than replaced, and the retention campaign has to show that a
 * pruned run's storage is actually gone rather than merely hidden from a
 * listing. Both are statements about bytes on disk, so both read the bytes.
 *
 * The layout `wrangler dev --persist-to DIR` writes is:
 *
 *   DIR/v3/do/<worker-name>-<class-name>/<object-id>.sqlite
 *
 * The directory name is the whole namespace-identity question for the upgrade
 * campaign: two builds share objects if and only if they agree on the Worker
 * name and the Durable Object class name, because those two strings are what
 * the directory is named after and the object id is derived within it. If the
 * two builds produced different directories the campaign would be comparing
 * two unrelated databases and every result would be meaningless.
 *
 * Every engine object carries a `_rm_meta` table with `format_version`,
 * `do_role`, and `do_key`, so one pass over the directory says what each
 * object is and which schema version it is on.
 */
import { Database } from "bun:sqlite";
import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";

export interface ObjectState {
  file: string;
  id: string;
  formatVersion: number | undefined;
  role: string | undefined;
  key: string | undefined;
  env: string | undefined;
  tables: string[];
  /** Row counts for a few tables that matter to the retention campaign. */
  rowCounts: Record<string, number>;
}

/** Namespace directories under a persist dir, as `<worker>-<class>` names. */
export function namespaceDirs(persistTo: string): string[] {
  const root = join(persistTo, "v3", "do");
  if (!existsSync(root)) return [];
  return readdirSync(root, { withFileTypes: true })
    .filter((e) => e.isDirectory())
    .map((e) => e.name)
    .sort();
}

/** Absolute paths of every object database in a namespace directory. */
export function objectFiles(persistTo: string, namespace: string): string[] {
  const dir = join(persistTo, "v3", "do", namespace);
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .filter((f) => f.endsWith(".sqlite"))
    .map((f) => join(dir, f))
    .sort();
}

const COUNTED = ["run_step", "run_log", "queue_item", "index_row", "batch_member", "bulk_member"];

/**
 * Read one object. Opened read-only, and every failure is swallowed into
 * `undefined` fields: a database being written by a live process can be
 * momentarily unreadable, and that is not a finding.
 */
export function readObject(file: string, opts: { counts?: boolean } = {}): ObjectState {
  const id = file.split("/").pop()!.replace(/\.sqlite$/, "");
  const base: ObjectState = {
    file,
    id,
    formatVersion: undefined,
    role: undefined,
    key: undefined,
    env: undefined,
    tables: [],
    rowCounts: {},
  };
  let db: Database | undefined;
  try {
    db = new Database(file, { readonly: true });
    const tables = db
      .query(`SELECT name FROM sqlite_master WHERE type='table'`)
      .all() as Array<{ name: string }>;
    base.tables = tables.map((t) => t.name).sort();
    if (base.tables.includes("_rm_meta")) {
      const rows = db.query(`SELECT key, value FROM _rm_meta`).all() as Array<{
        key: string;
        value: string;
      }>;
      for (const row of rows) {
        if (row.key === "format_version") base.formatVersion = Number(row.value);
        if (row.key === "do_role") base.role = row.value;
        if (row.key === "do_key") base.key = row.value;
        if (row.key === "do_env") base.env = row.value;
      }
    }
    if (opts.counts) {
      for (const table of COUNTED) {
        if (!base.tables.includes(table)) continue;
        try {
          const n = db.query(`SELECT COUNT(*) AS n FROM "${table}"`).get() as { n: number };
          base.rowCounts[table] = n.n;
        } catch {
          // Unreadable mid-write. Leave it out.
        }
      }
    }
  } catch {
    // Locked or torn. Report what was learned, which may be nothing.
  } finally {
    db?.close();
  }
  return base;
}

export interface StateSnapshot {
  namespaces: string[];
  objects: ObjectState[];
  /** Object count by `do_role`, with `unknown` for objects with no meta yet. */
  byRole: Record<string, number>;
  /** Object count by format version. */
  byVersion: Record<string, number>;
}

/** Read every object under every namespace directory of a persist dir. */
export function snapshotState(persistTo: string, opts: { counts?: boolean } = {}): StateSnapshot {
  const namespaces = namespaceDirs(persistTo);
  const objects: ObjectState[] = [];
  for (const ns of namespaces) {
    for (const file of objectFiles(persistTo, ns)) objects.push(readObject(file, opts));
  }
  const byRole: Record<string, number> = {};
  const byVersion: Record<string, number> = {};
  for (const o of objects) {
    const role = o.role ?? "unknown";
    byRole[role] = (byRole[role] ?? 0) + 1;
    const v = o.formatVersion === undefined ? "none" : `v${o.formatVersion}`;
    byVersion[v] = (byVersion[v] ?? 0) + 1;
  }
  return { namespaces, objects, byRole, byVersion };
}

/** Objects whose format version changed between two snapshots, keyed by file. */
export function versionDiff(
  before: StateSnapshot,
  after: StateSnapshot
): Array<{ id: string; role?: string; key?: string; from?: number; to?: number }> {
  const prior = new Map(before.objects.map((o) => [o.id, o]));
  const out: Array<{ id: string; role?: string; key?: string; from?: number; to?: number }> = [];
  for (const o of after.objects) {
    const was = prior.get(o.id);
    if (was?.formatVersion === o.formatVersion) continue;
    out.push({
      id: o.id,
      role: o.role ?? was?.role,
      key: o.key ?? was?.key,
      from: was?.formatVersion,
      to: o.formatVersion,
    });
  }
  return out;
}
