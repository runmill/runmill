import type { DORole } from "./naming";

/**
 * The `_rm_meta` row in which an object records its storage layout and its
 * identity. Kept apart from `layout.ts` so the migration ladder can write it
 * without importing the layout catalogue (which imports the ladder).
 */

export type StorageLayout = "full" | "lean";

/**
 * What an object records about itself, in the `_rm_meta` row `object`: its
 * layout, and its identity once something named it. A lean object always has
 * its role; it may lack a name when it was created by a call that knows the
 * role but not the name (a cancel before the run's first start, a pause of a
 * queue nothing has enqueued on yet). A full object created before format 32
 * and never named has neither.
 */
export interface StoredObject {
  layout: StorageLayout;
  role?: DORole;
  env?: string;
  key?: string;
}

export const OBJECT_META_KEY = "object";

export function readStoredObject(sql: SqlStorage): StoredObject | undefined {
  const row = sql.exec(`SELECT value FROM _rm_meta WHERE key = ?`, OBJECT_META_KEY).toArray()[0];
  if (row === undefined) return undefined;
  return JSON.parse(String(row.value)) as StoredObject;
}

export function writeStoredObject(sql: SqlStorage, o: StoredObject): void {
  // Only the fields that are set, in a fixed order, so the row stays short.
  const value: StoredObject = { layout: o.layout };
  if (o.role !== undefined) value.role = o.role;
  if (o.env !== undefined) value.env = o.env;
  if (o.key !== undefined) value.key = o.key;
  sql.exec(
    `INSERT INTO _rm_meta (key, value) VALUES (?, ?)
     ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
    OBJECT_META_KEY,
    JSON.stringify(value)
  );
}

