import type pg from "pg"
import { readShippedMigrations } from "../shared/frameworkSchemaShape.js"

/**
 * Applies the shipped PostgreSQL reference migrations numbered after `after` and up to `upTo` to `schema` (the files are written against
 * `framework_test`). Every file is safe to re-run.
 */
export async function applyShippedPgMigrations(pool: pg.Pool, schema: string, upTo = Number.POSITIVE_INFINITY, after = 0): Promise<void> {
  for (const migration of await readShippedMigrations("postgres")) if (Number.parseInt(migration.name, 10) <= upTo && Number.parseInt(migration.name, 10) > after) await pool.query(migration.sql.replaceAll("framework_test", schema))
}
