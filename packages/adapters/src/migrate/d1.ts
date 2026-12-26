import { resolveNumberSetting } from "@xonava/core/domain"
import type { AdminSchemaPorts } from "@xonava/core/admin"
import type { FrameworkDomain } from "../drizzle-shared/frameworkDomains"
import { FRAMEWORK_SCHEMA_VERSION_TABLE } from "../drizzle-shared/frameworkSchema"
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
  /** The domains whose tables this database gets (default: every domain). The domains they need are added. */
  readonly domains?: readonly FrameworkDomain[]
  /** How long an apply lease lasts without renewal (default 10 minutes); it is renewed before every migration. */
  readonly lockTtlMs?: number
  /** The clock of the lease, in epoch milliseconds (default `Date.now`). */
  readonly now?: () => number
  /** Names the lease owner (default: a random id), so tests can tell two appliers apart. */
  readonly owner?: string
}

/** The table that holds the apply lease. It is not a framework table and no migration creates it. */
export const D1_APPLY_LOCK_TABLE = "xonava_schema_apply_lock"
const DEFAULT_LOCK_TTL_MS = 10 * 60 * 1000

const rows = async (database: D1MigrationDatabase, sql: string, ...values: unknown[]): Promise<Record<string, unknown>[]> =>
  ((await database.prepare(sql).bind(...values).all()).results ?? []) as Record<string, unknown>[]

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
    dialect: "d1", shipped, ...(options.domains === undefined ? {} : { domains: options.domains }),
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
          async read(tables) {
            const recorded = await readD1FrameworkMigrations(database, {})
            const found = tables.length === 0 ? [] : await rows(database, "SELECT name FROM sqlite_master WHERE type IN ('table', 'view') AND name IN (SELECT value FROM json_each(?))", JSON.stringify(tables))
            return { recorded, tables: found.map((row) => String(row.name)) }
          },
          columns: (domains) => assertD1FrameworkSchemaColumns(database, { domains }),
          indexes: async () => (await rows(database, "SELECT name FROM sqlite_master WHERE type = 'index'")).map((row) => String(row.name)),
          async apply(id) { await database.batch(d1Statements(readShippedMigration("d1", id, shipped)).map((statement) => database.prepare(statement))) },
          async record(ids) {
            await database.prepare(`INSERT OR IGNORE INTO ${FRAMEWORK_SCHEMA_VERSION_TABLE} (migration_id, applied_at_ms) SELECT value, ? FROM json_each(?)`).bind(now(), JSON.stringify(ids)).run()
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
