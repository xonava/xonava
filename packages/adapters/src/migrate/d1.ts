import type { AdminSchemaPorts } from "@xonava/core/admin"
import { D1_FRAMEWORK_MIGRATIONS } from "../drizzle-d1/schema/frameworkSchema"
import { assertD1FrameworkSchemaColumns, readD1FrameworkMigrations, type D1SchemaVersionDatabase } from "../drizzle-d1/frameworkSchemaVersion"
import { createSchemaMigrator, SCHEMA_LOCKED, type SchemaDriver, type SchemaSession } from "./migrator"
import { d1Statements, readShippedMigration } from "./sources"

/** A D1 statement as the migrator uses it. */
export interface D1MigrationStatement {
  bind(...values: unknown[]): D1MigrationStatement
  all(): Promise<{ results?: unknown[] }>
  run(): Promise<unknown>
}
/** The D1 binding: `prepare` and the atomic `batch` (every statement of a batch commits together or not at all). */
export interface D1MigrationDatabase extends D1SchemaVersionDatabase {
  prepare(sql: string): D1MigrationStatement & { bind(...values: unknown[]): D1MigrationStatement & { all(): Promise<{ results?: unknown[] }> } }
  batch(statements: D1MigrationStatement[]): Promise<unknown[]>
}

export interface D1SchemaMigratorOptions {
  readonly database: D1MigrationDatabase
  /** How long an apply lease lasts without renewal (default 10 minutes); it is renewed before every migration. */
  readonly lockTtlMs?: number
  /** The clock of the lease, in epoch milliseconds (default `Date.now`). */
  readonly now?: () => number
  /** Names the lease owner (default: a random id), so tests can tell two appliers apart. */
  readonly owner?: string
}

/** The table that holds the apply lease. It is not a framework table and no migration creates it. */
export const D1_APPLY_LOCK_TABLE = "xonava_schema_apply_lock"
const PROBE_TABLE = "framework_records"
const DEFAULT_LOCK_TTL_MS = 10 * 60 * 1000
/** Tables of the deployment: the shipped files alter them before `0010` creates them on a new database, where those statements have nothing to act on. */
const DEPLOYMENT_OWNED = ["jobs", "schedules"] as const
const TARGET = /^(?:ALTER TABLE|CREATE (?:UNIQUE )?INDEX (?:IF NOT EXISTS )?\S+ ON)\s+(\w+)/i

const rows = async (database: D1MigrationDatabase, sql: string, ...values: unknown[]): Promise<Record<string, unknown>[]> =>
  ((await database.prepare(sql).bind(...values).all()).results ?? []) as Record<string, unknown>[]

/**
 * The statements of a file that apply to this database: a statement on a deployment-owned table (`jobs`, `schedules`) that does not
 * exist yet is dropped when the same file does not create it (`0010` creates them with every column the earlier files add).
 */
export async function applicableD1Statements(database: D1MigrationDatabase, source: string): Promise<string[]> {
  const statements = d1Statements(source)
  const created = new Set(statements.flatMap((statement) => { const m = /^CREATE TABLE IF NOT EXISTS (\w+)/i.exec(statement); return m === null ? [] : [m[1]!.toLowerCase()] }))
  const missing = new Set<string>()
  for (const table of DEPLOYMENT_OWNED) if ((await rows(database, "SELECT 1 AS present FROM sqlite_master WHERE type = 'table' AND name = ?", table)).length === 0 && !created.has(table)) missing.add(table)
  return statements.filter((statement) => { const target = TARGET.exec(statement)?.[1]?.toLowerCase(); return target === undefined || !missing.has(target) })
}

/**
 * The D1 schema migrator: reads `xonava_schema_version` (the same reading as `assertD1FrameworkSchemaVersion`) and applies each
 * shipped file as one atomic `batch`, so a failing migration leaves nothing of itself behind.
 *
 * D1 has no session lock and no interactive transaction. The migrator serialises appliers with a lease row
 * (`xonava_schema_apply_lock`): taking it is one compare-and-set statement, it is renewed before every migration, and a crashed
 * applier's lease expires after `lockTtlMs`. That excludes concurrent CLI runs; it cannot exclude a writer that applies files by hand.
 */
export function createD1SchemaMigrator(options: D1SchemaMigratorOptions): AdminSchemaPorts {
  const database = options.database
  const now = options.now ?? Date.now
  const ttl = options.lockTtlMs ?? DEFAULT_LOCK_TTL_MS
  const shipped = D1_FRAMEWORK_MIGRATIONS
  const driver: SchemaDriver = {
    dialect: "d1", shipped, versionMigration: "0006_schema_version",
    async session(exclusive, work) {
      const owner = options.owner ?? `cli-${Math.random().toString(36).slice(2, 12)}`
      const renew = async (): Promise<boolean> => {
        await database.prepare(`UPDATE ${D1_APPLY_LOCK_TABLE} SET expires_at_ms = ? WHERE id = 1 AND owner = ?`).bind(now() + ttl, owner).run()
        return (await rows(database, `SELECT owner FROM ${D1_APPLY_LOCK_TABLE} WHERE id = 1`))[0]?.owner === owner
      }
      if (exclusive) {
        await database.prepare(`CREATE TABLE IF NOT EXISTS ${D1_APPLY_LOCK_TABLE} (id INTEGER PRIMARY KEY CHECK (id = 1), owner TEXT NOT NULL, expires_at_ms INTEGER NOT NULL)`).run()
        // One statement: insert the lease, or take over a lease that has expired. A live lease of another owner is left as it is.
        await database.prepare(`INSERT INTO ${D1_APPLY_LOCK_TABLE} (id, owner, expires_at_ms) VALUES (1, ?, ?) ON CONFLICT(id) DO UPDATE SET owner = excluded.owner, expires_at_ms = excluded.expires_at_ms WHERE ${D1_APPLY_LOCK_TABLE}.expires_at_ms <= ?`).bind(owner, now() + ttl, now()).run()
        if ((await rows(database, `SELECT owner FROM ${D1_APPLY_LOCK_TABLE} WHERE id = 1`))[0]?.owner !== owner) return SCHEMA_LOCKED
      }
      try {
        const session: SchemaSession = {
          async read() {
            const recorded = await readD1FrameworkMigrations(database, {})
            return { recorded, hasFrameworkTables: (await rows(database, "SELECT 1 AS present FROM sqlite_master WHERE type = 'table' AND name = ?", PROBE_TABLE)).length > 0 }
          },
          columns: () => assertD1FrameworkSchemaColumns(database, {}),
          async apply(id) {
            const statements = await applicableD1Statements(database, readShippedMigration("d1", id, shipped))
            // D1 refuses an empty batch: a file whose every statement targets a table this database does not hold has nothing to run.
            if (statements.length > 0) await database.batch(statements.map((statement) => database.prepare(statement)))
          },
          holdsLock: renew,
        }
        return await work(session)
      } finally {
        if (exclusive) await database.prepare(`DELETE FROM ${D1_APPLY_LOCK_TABLE} WHERE id = 1 AND owner = ?`).bind(owner).run().catch(() => undefined)
      }
    },
  }
  return createSchemaMigrator(driver)
}
