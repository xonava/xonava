import { PG_FRAMEWORK_MIGRATIONS } from "../drizzle-pg/schema/frameworkSchema"
import { assertPgFrameworkSchemaColumns, readPgFrameworkMigrations } from "../drizzle-pg/frameworkSchemaVersion"
import { FRAMEWORK_SCHEMA_VERSION_TABLE, frameworkIdentifier } from "../drizzle-shared/frameworkSchema"
import type { FrameworkDomain } from "../drizzle-shared/frameworkDomains"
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
  /** The domains whose tables this database gets (default: every domain). The domains they need are added. */
  readonly domains?: readonly FrameworkDomain[]
}

/** The schema every reference PostgreSQL file is written against. */
const REFERENCE_SCHEMA = "framework_test"

/** The advisory lock key text of a schema: one applier per schema at a time, whichever process it runs in. */
export const pgSchemaLockKey = (schema: string): string => `xonava:framework-schema:${schema}`

/** Retargets a reference file at another schema, as the fixture bootstrap does. The name is a validated identifier. */
export function retargetPgMigration(sql: string, schema: string): string {
  return schema === REFERENCE_SCHEMA ? sql : sql.replaceAll(REFERENCE_SCHEMA, schema)
}

/**
 * The PostgreSQL schema migrator: reads `xonava_schema_version` (the same reading as `assertPgFrameworkSchemaVersion`) and applies the
 * files of the selected domains in order, each as one multi-statement query (which PostgreSQL runs as one transaction), holding a session
 * advisory lock so that a second applier is refused rather than raced.
 */
export function createPgSchemaMigrator(options: PgSchemaMigratorOptions): AdminSchemaPorts {
  const schema = frameworkIdentifier("PostgreSQL", options.schema ?? "public", "schema name")
  const shipped = PG_FRAMEWORK_MIGRATIONS
  const driver: SchemaDriver = {
    dialect: "postgres", shipped, ...(options.domains === undefined ? {} : { domains: options.domains }),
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
          async read(tables) {
            const recorded = await readPgFrameworkMigrations(connection, { schema })
            const found = tables.length === 0 ? [] : (await connection.query("SELECT c.relname AS name FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname = $1 AND c.relname = ANY ($2::text[]) AND c.relkind NOT IN ('i', 'I')", [schema, tables])).rows
            return { recorded, tables: found.map((row) => String((row as { name: unknown }).name)) }
          },
          columns: (domains) => assertPgFrameworkSchemaColumns(connection, { schema, domains, table: FRAMEWORK_SCHEMA_VERSION_TABLE }),
          indexes: async () => (await connection.query("SELECT indexname AS name FROM pg_indexes WHERE schemaname = $1", [schema])).rows.map((row) => String((row as { name: unknown }).name)),
          async apply(id) { await connection.query(retargetPgMigration(readShippedMigration("postgres", id, shipped), schema)) },
          async record(ids) { await connection.query(`INSERT INTO "${schema}"."${FRAMEWORK_SCHEMA_VERSION_TABLE}" (migration_id) SELECT unnest($1::text[]) ON CONFLICT (migration_id) DO NOTHING`, [ids]) },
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
