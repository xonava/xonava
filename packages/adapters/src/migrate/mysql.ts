import type { AdminSchemaPorts } from "@xonava/core/admin"
import type { FrameworkDomain } from "../drizzle-shared/frameworkDomains"
import { FRAMEWORK_SCHEMA_VERSION_TABLE } from "../drizzle-shared/frameworkSchema"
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
  /** The domains whose tables this database gets (default: every domain). The domains they need are added. */
  readonly domains?: readonly FrameworkDomain[]
}

const rowsOf = (result: unknown): Record<string, unknown>[] => (Array.isArray(result) && Array.isArray(result[0]) ? result[0] : []) as Record<string, unknown>[]

/** The named lock text of the database the connection is on: 14 + 40 characters, inside MySQL's 64-character limit. */
export const MYSQL_LOCK_NAME_SQL = "CONCAT('xonava_schema:', LEFT(SHA2(DATABASE(), 256), 40))"

/**
 * The MySQL schema migrator: reads `xonava_schema_version` (the same reading as `assertMySqlFrameworkSchemaVersion`) and applies the
 * files of the selected domains in order, statement by statement, holding a `GET_LOCK` named lock so that a second applier is refused
 * rather than raced. MySQL commits every DDL statement, so a run can stop inside a file. The domain is recorded before its first table
 * and the file after its last, so the next run knows the tables are its own and completes them (`CREATE TABLE IF NOT EXISTS`).
 */
export function createMySqlSchemaMigrator(options: MySqlSchemaMigratorOptions): AdminSchemaPorts {
  const database = options.database === undefined ? undefined : mysqlIdentifier(options.database, "database name")
  const shipped = MYSQL_FRAMEWORK_MIGRATIONS
  const driver: SchemaDriver = {
    dialect: "mysql", shipped, ...(options.domains === undefined ? {} : { domains: options.domains }),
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
          async read(tables) {
            const recorded = await readMySqlFrameworkMigrations(connection, {})
            const found = tables.length === 0 ? [] : rowsOf(await connection.query("SELECT TABLE_NAME AS name FROM information_schema.TABLES WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME IN (?)", [tables]))
            return { recorded, tables: found.map((row) => String(row.name)) }
          },
          columns: (domains) => assertMySqlFrameworkSchemaColumns(connection, { domains }),
          indexes: async () => rowsOf(await connection.query("SELECT DISTINCT INDEX_NAME AS name FROM information_schema.STATISTICS WHERE TABLE_SCHEMA=DATABASE()")).map((row) => String(row.name)),
          async record(ids) { await connection.query(`INSERT IGNORE INTO \`${FRAMEWORK_SCHEMA_VERSION_TABLE}\` (migration_id) VALUES ?`, [ids.map((id) => [id])]) },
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
