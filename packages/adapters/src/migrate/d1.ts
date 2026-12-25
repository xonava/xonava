import { resolveNumberSetting } from "@xonava/core/domain"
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
/**
 * The reviewed list of statements a fresh database cannot run in file order, and only these. Each entry says: the statements of migration
 * `migration` that add `columns` to (or index) `table` have nothing to act on while `table` does not exist, because a later migration
 * (`createdBy`) creates it with those columns already in. A test holds each entry to that claim against the shipped files.
 *
 * Nothing else is ever skipped: any other statement on a missing table, in any migration (including one added later), fails the apply.
 * Adding an entry is a reviewed change to this list, with its reason.
 */
export interface D1DeferredTable {
  readonly migration: string
  readonly table: string
  /** The columns the migration adds to, or indexes on, the table. */
  readonly columns: readonly string[]
  /** The later migration that creates the table with those columns. */
  readonly createdBy: string
  readonly reason: string
}
const FRESH_DATABASE = "a new database has no jobs/schedules tables until 0010 creates them, and 0010 creates them with this column already"
export const D1_DEFERRED_TABLES: readonly D1DeferredTable[] = Object.freeze([
  { migration: "0003_job_partition_head_index", table: "jobs", columns: ["partition_key", "scope", "tenant_id", "status"], createdBy: "0010_remaining_framework_tables", reason: `the partition-head index: ${FRESH_DATABASE}'s index list` },
  { migration: "0005_job_scope_key", table: "jobs", columns: ["scope_key"], createdBy: "0010_remaining_framework_tables", reason: FRESH_DATABASE },
  { migration: "0005_job_scope_key", table: "schedules", columns: ["scope_key"], createdBy: "0010_remaining_framework_tables", reason: FRESH_DATABASE },
  { migration: "0007_schedule_failure_count", table: "schedules", columns: ["failure_count"], createdBy: "0010_remaining_framework_tables", reason: FRESH_DATABASE },
  { migration: "0009_durable_execution_authority", table: "jobs", columns: ["authority"], createdBy: "0010_remaining_framework_tables", reason: FRESH_DATABASE },
  { migration: "0009_durable_execution_authority", table: "schedules", columns: ["authority"], createdBy: "0010_remaining_framework_tables", reason: FRESH_DATABASE },
].map((entry) => Object.freeze({ ...entry, columns: Object.freeze([...entry.columns]) })))

const ADD_COLUMN = /^ALTER TABLE\s+(\w+)\s+ADD COLUMN\s+(\w+)/i
const INDEX = /^CREATE (?:UNIQUE )?INDEX (?:IF NOT EXISTS )?\S+ ON\s+(\w+)\s*\(([^)]*)\)/i

/** The table a statement acts on and the columns it names, for the two statement forms the list can cover. */
function deferrable(statement: string): { table: string; columns: string[] } | undefined {
  const add = ADD_COLUMN.exec(statement)
  if (add !== null) return { table: add[1]!.toLowerCase(), columns: [add[2]!.toLowerCase()] }
  const index = INDEX.exec(statement)
  if (index !== null) return { table: index[1]!.toLowerCase(), columns: index[2]!.split(",").map((part) => part.trim().split(/\s+/)[0]!.toLowerCase()) }
  return undefined
}

const rows = async (database: D1MigrationDatabase, sql: string, ...values: unknown[]): Promise<Record<string, unknown>[]> =>
  ((await database.prepare(sql).bind(...values).all()).results ?? []) as Record<string, unknown>[]

/**
 * The statements of migration `id` to run on this database: a statement that `D1_DEFERRED_TABLES` lists for this migration is dropped
 * while its table does not exist; every other statement runs, and fails the apply if it cannot.
 */
export async function applicableD1Statements(database: D1MigrationDatabase, id: string, source: string): Promise<string[]> {
  const listed = D1_DEFERRED_TABLES.filter((entry) => entry.migration === id)
  const missing = new Set<string>()
  for (const entry of listed) if ((await rows(database, "SELECT 1 AS present FROM sqlite_master WHERE type = 'table' AND name = ?", entry.table)).length === 0) missing.add(entry.table)
  return d1Statements(source).filter((statement) => {
    const target = deferrable(statement)
    if (target === undefined || !missing.has(target.table)) return true
    return !listed.some((entry) => entry.table === target.table && target.columns.every((column) => entry.columns.includes(column)))
  })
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
  const ttl = resolveNumberSetting("D1 migrator lockTtlMs", { default: DEFAULT_LOCK_TTL_MS, min: 1, max: 86_400_000 }, options.lockTtlMs)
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
            const statements = await applicableD1Statements(database, id, readShippedMigration("d1", id, shipped))
            // D1 refuses an empty batch: a file whose every statement is a listed deferral on a table this database does not hold has nothing to run.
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
