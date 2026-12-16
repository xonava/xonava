import type { AdminSchemaPorts } from "@xonava/core/admin"
import { MYSQL_FRAMEWORK_MIGRATIONS } from "../drizzle-mysql/schema/frameworkSchema"
import { assertMySqlFrameworkSchemaColumns, readMySqlFrameworkMigrations } from "../drizzle-mysql/frameworkSchemaVersion"
import { mysqlIdentifier } from "../drizzle-mysql/mysqlIdentifiers"
import { createSchemaMigrator, SCHEMA_LOCKED, type SchemaDriver, type SchemaSession } from "./migrator"
import { mysqlStatements, readShippedMigration } from "./sources"

/** One checked-out connection of a `mysql2/promise` Pool. The named lock lives on it. */
export interface MySqlMigrationConnection {
  query(sql: string, values?: unknown[]): Promise<unknown>
  release(): void
  /** Closes the connection instead of returning it to the pool (mysql2's `destroy`), used when a named lock could not be released. */
  destroy?(): void
}
export interface MySqlMigrationPool { getConnection(): Promise<MySqlMigrationConnection> }

export interface MySqlSchemaMigratorOptions {
  readonly pool: MySqlMigrationPool
  /** The database holding the framework tables (default: the connection's current database, which is where the reference files create them). */
  readonly database?: string
}

const PROBE_TABLE = "records"
const rowsOf = (result: unknown): Record<string, unknown>[] => (Array.isArray(result) && Array.isArray(result[0]) ? result[0] : []) as Record<string, unknown>[]

/** The named lock text of the database the connection is on: 14 + 40 characters, inside MySQL's 64-character limit. */
export const MYSQL_LOCK_NAME_SQL = "CONCAT('xonava_schema:', LEFT(SHA2(DATABASE(), 256), 40))"

/**
 * The MySQL schema migrator: reads `xonava_schema_version` (the same reading as `assertMySqlFrameworkSchemaVersion`) and applies the
 * shipped reference files in order, statement by statement (MySQL commits DDL implicitly, so a file is not atomic), holding a
 * `GET_LOCK` named lock so that a second applier is refused rather than raced. The files are not re-runnable after a partial
 * failure: the failure report names the migration, and the schema version table never records a migration that did not finish.
 */
export function createMySqlSchemaMigrator(options: MySqlSchemaMigratorOptions): AdminSchemaPorts {
  const database = options.database === undefined ? undefined : mysqlIdentifier(options.database, "database name")
  const shipped = MYSQL_FRAMEWORK_MIGRATIONS
  const driver: SchemaDriver = {
    dialect: "mysql", shipped, versionMigration: "0007_schema_version",
    async session(exclusive, work) {
      const connection = await options.pool.getConnection()
      let locked = false
      let unlockFailed = false
      try {
        if (database !== undefined) await connection.query(`USE \`${database}\``)
        if (exclusive) {
          const got = rowsOf(await connection.query(`SELECT GET_LOCK(${MYSQL_LOCK_NAME_SQL}, 0) AS locked`))
          if (Number(got[0]?.locked) !== 1) return SCHEMA_LOCKED
          locked = true
        }
        const session: SchemaSession = {
          async read() {
            const recorded = await readMySqlFrameworkMigrations(connection, {})
            const probe = rowsOf(await connection.query("SELECT 1 AS present FROM information_schema.TABLES WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME=?", [PROBE_TABLE]))
            return { recorded, hasFrameworkTables: probe.length > 0 }
          },
          columns: () => assertMySqlFrameworkSchemaColumns(connection, {}),
          async apply(id) { for (const statement of mysqlStatements(readShippedMigration("mysql", id, shipped))) await connection.query(statement) },
          holdsLock: async () => true,
        }
        return await work(session)
      } finally {
        if (locked) { try { await connection.query(`SELECT RELEASE_LOCK(${MYSQL_LOCK_NAME_SQL})`) } catch { unlockFailed = true } }
        if (unlockFailed && connection.destroy !== undefined) connection.destroy(); else connection.release()
      }
    },
  }
  return createSchemaMigrator(driver)
}
