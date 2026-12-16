import { PG_FRAMEWORK_MIGRATIONS } from "../drizzle-pg/schema/frameworkSchema"
import { assertPgFrameworkSchemaColumns, readPgFrameworkMigrations } from "../drizzle-pg/frameworkSchemaVersion"
import { FRAMEWORK_SCHEMA_VERSION_TABLE, frameworkIdentifier } from "../drizzle-shared/frameworkSchema"
import type { AdminSchemaPorts } from "@xonava/core/admin"
import { createSchemaMigrator, SCHEMA_LOCKED, type SchemaDriver, type SchemaSession } from "./migrator"
import { readShippedMigration } from "./sources"

/** One checked-out connection of a `pg` Pool (or a client with the same shape). The advisory lock lives on it. */
export interface PgMigrationConnection {
  query(text: string, values?: unknown[]): Promise<{ rows: unknown[] }>
  /** Returns the connection to its pool; called with an error to destroy it instead (pg's `release(err)`). */
  release(error?: Error | boolean): void
}
/** A `pg` Pool: the migrator checks one connection out per status or apply and returns it. */
export interface PgMigrationPool { connect(): Promise<PgMigrationConnection> }

export interface PgSchemaMigratorOptions {
  readonly pool: PgMigrationPool
  /** The schema the framework tables live in (default `public`, the stores' default). The reference files name `framework_test`; it is replaced by this name. */
  readonly schema?: string
}

/** The schema every reference PostgreSQL file is written against. */
const REFERENCE_SCHEMA = "framework_test"
/** The first reference migration creates `records`: its presence tells a database that holds framework tables of some version. */
const PROBE_TABLE = "records"

/** The advisory lock key text of a schema: one applier per schema at a time, whichever process it runs in. */
export const pgSchemaLockKey = (schema: string): string => `xonava:framework-schema:${schema}`

/** Retargets a reference file at another schema, as the fixture bootstrap does. The name is a validated identifier. */
export function retargetPgMigration(sql: string, schema: string): string {
  return schema === REFERENCE_SCHEMA ? sql : sql.replaceAll(REFERENCE_SCHEMA, schema)
}

/**
 * The PostgreSQL schema migrator: reads `xonava_schema_version` (the same reading as `assertPgFrameworkSchemaVersion`) and applies the
 * shipped reference files in order, each as one multi-statement query (every file is idempotent on PostgreSQL), holding a session
 * advisory lock so that a second applier is refused rather than raced.
 */
export function createPgSchemaMigrator(options: PgSchemaMigratorOptions): AdminSchemaPorts {
  const schema = frameworkIdentifier("PostgreSQL", options.schema ?? "public", "schema name")
  const shipped = PG_FRAMEWORK_MIGRATIONS
  const driver: SchemaDriver = {
    dialect: "postgres", shipped, versionMigration: "0006_schema_version", rerunnable: true,
    async session(exclusive, work) {
      const connection = await options.pool.connect()
      let broken: Error | undefined
      let locked = false
      try {
        if (exclusive) {
          const got = await connection.query("SELECT pg_try_advisory_lock(hashtextextended($1::text, 0)) AS locked", [pgSchemaLockKey(schema)])
          if ((got.rows[0] as { locked?: unknown } | undefined)?.locked !== true) return SCHEMA_LOCKED
          locked = true
        }
        const session: SchemaSession = {
          async read() {
            const recorded = await readPgFrameworkMigrations(connection, { schema })
            const probe = await connection.query("SELECT to_regclass(format('%I.%I', $1::text, $2::text)) IS NOT NULL AS present", [schema, PROBE_TABLE])
            return { recorded, hasFrameworkTables: (probe.rows[0] as { present?: unknown } | undefined)?.present === true }
          },
          columns: () => assertPgFrameworkSchemaColumns(connection, { schema, table: FRAMEWORK_SCHEMA_VERSION_TABLE }),
          async apply(id) { await connection.query(retargetPgMigration(readShippedMigration("postgres", id, shipped), schema)) },
          // The advisory lock belongs to this session and cannot be taken away while it is open.
          holdsLock: async () => true,
        }
        return await work(session)
      } catch (error) {
        broken = error instanceof Error ? error : new Error(String(error))
        throw error
      } finally {
        let unlockFailed = false
        if (locked) {
          try { await connection.query("SELECT pg_advisory_unlock(hashtextextended($1::text, 0))", [pgSchemaLockKey(schema)]) } catch { unlockFailed = true }
        }
        // A connection whose lock could not be dropped is destroyed: closing the session releases the lock.
        connection.release(unlockFailed ? (broken ?? new Error("advisory unlock failed")) : undefined)
      }
    },
  }
  return createSchemaMigrator(driver)
}
