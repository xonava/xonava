import mysql from "mysql2/promise"
import type { Pool } from "mysql2/promise"
import { is, SQL } from "drizzle-orm"
import { getTableConfig, MySqlDialect, type MySqlTable } from "drizzle-orm/mysql-core"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { runFrameworkStartupChecks } from "@xonava/core/bootstrap"
import { ConfigurationError } from "@xonava/core/domain"
import { assertMySqlFrameworkSchemaVersion, createMySqlFrameworkSchemaCheck } from "@xonava/adapters/drizzle-mysql"
import { createMySqlFrameworkSchema, MYSQL_FRAMEWORK_MIGRATIONS } from "@xonava/adapters/drizzle-mysql/schema"
import { mysqlCertificationUrl } from "./database.js"
import { expectSameTables, normalizeSqlExpression, readShippedMigrations, sortedRecord, type ColumnShape, type TableShape } from "../shared/frameworkSchemaShape.js"

// Throwaway databases: other suites use the regular test database concurrently.
const DATABASE = `eq_framework_schema_${process.pid}`
const VERSION_DATABASE = `eq_framework_version_${process.pid}`
/** The reference migrations' sample domain table; it is not a framework table. */
const FIXTURE_ONLY = ["records"]

const dialect = new MySqlDialect()
const render = (value: SQL) => dialect.sqlToQuery(value).sql
const statements = (source: string) => source.split("\n").filter((line) => !line.trim().startsWith("--")).join("\n").split(";").map((value) => value.trim()).filter(Boolean)

function poolFor(database: string): Pool {
  const url = new URL(mysqlCertificationUrl())
  url.pathname = `/${database}`
  return mysql.createPool({ uri: url.toString(), connectionLimit: 2 })
}

/** Applies the shipped files to a fresh database. Every statement runs once, as on a new deployment. */
async function applyShipped(pool: Pool, upTo = Number.POSITIVE_INFINITY): Promise<void> {
  for (const migration of await readShippedMigrations("mysql")) if (Number.parseInt(migration.name, 10) <= upTo) for (const statement of statements(migration.sql)) await pool.query(statement)
}

type Row = Record<string, unknown>
const rows = async (pool: Pool, sql: string, values: unknown[]): Promise<Row[]> => (await pool.query(sql, values))[0] as Row[]

async function catalogShapes(pool: Pool, database: string): Promise<Record<string, TableShape>> {
  const tables = (await rows(pool, "SELECT TABLE_NAME AS name FROM information_schema.TABLES WHERE TABLE_SCHEMA = ? AND TABLE_TYPE = 'BASE TABLE'", [database])).map((row) => String(row.name)).filter((name) => !FIXTURE_ONLY.includes(name))
  const shapes: [string, TableShape][] = []
  for (const table of tables) {
    const columns = await rows(pool, "SELECT COLUMN_NAME AS name, COLUMN_TYPE AS type, IS_NULLABLE AS nullable, COLUMN_DEFAULT AS dflt, EXTRA AS extra, COLLATION_NAME AS collation, GENERATION_EXPRESSION AS generation FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ?", [database, table])
    const indexes = await rows(pool, "SELECT INDEX_NAME AS name, NON_UNIQUE AS nonUnique, GROUP_CONCAT(COLUMN_NAME ORDER BY SEQ_IN_INDEX) AS cols FROM information_schema.STATISTICS WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ? GROUP BY INDEX_NAME, NON_UNIQUE", [database, table])
    const checks = await rows(pool, "SELECT cc.CONSTRAINT_NAME AS name, cc.CHECK_CLAUSE AS clause FROM information_schema.CHECK_CONSTRAINTS cc JOIN information_schema.TABLE_CONSTRAINTS tc ON tc.CONSTRAINT_SCHEMA = cc.CONSTRAINT_SCHEMA AND tc.CONSTRAINT_NAME = cc.CONSTRAINT_NAME WHERE cc.CONSTRAINT_SCHEMA = ? AND tc.TABLE_NAME = ?", [database, table])
    const foreignKeys = await rows(pool, "SELECT CONSTRAINT_NAME AS name FROM information_schema.REFERENTIAL_CONSTRAINTS WHERE CONSTRAINT_SCHEMA = ? AND TABLE_NAME = ?", [database, table])
    const columnsOf = (index: Row) => String(index.cols).split(",")
    shapes.push([table, {
      columns: sortedRecord(columns.map((column): [string, ColumnShape] => {
        const extra = String(column.extra)
        return [String(column.name), {
          type: String(column.type), nullable: column.nullable === "YES", default: column.dflt === null ? null : String(column.dflt),
          generated: extra.includes("STORED GENERATED") ? normalizeSqlExpression(`${String(column.generation)} stored`) : null,
          identity: extra.includes("auto_increment") ? "auto_increment" : null,
          collation: column.collation === null ? null : String(column.collation),
        }]
      })),
      primaryKey: indexes.find((index) => index.name === "PRIMARY") ? columnsOf(indexes.find((index) => index.name === "PRIMARY")!) : [],
      uniques: sortedRecord(indexes.filter((index) => index.name !== "PRIMARY" && Number(index.nonUnique) === 0).map((index) => [String(index.name), columnsOf(index)])),
      indexes: sortedRecord(indexes.filter((index) => Number(index.nonUnique) === 1).map((index) => [String(index.name), { columns: columnsOf(index), where: null }])),
      checks: sortedRecord(checks.map((check) => [String(check.name), normalizeSqlExpression(String(check.clause))])),
      foreignKeys: sortedRecord(foreignKeys.map((key) => [String(key.name), "?"])),
    }])
  }
  return sortedRecord(shapes)
}

const STRING_TYPE = /^(varchar|char|text|tinytext|mediumtext|longtext)\b/
/** drizzle's type: a custom type carries `CHARACTER SET x COLLATE y`; a plain string column takes the database default collation. */
function drizzleColumnType(sqlType: string, defaultCollation: string): { type: string; collation: string | null } {
  const collated = /^(.*) CHARACTER SET \w+ COLLATE (\w+)$/.exec(sqlType)
  if (collated) return { type: collated[1]!, collation: collated[2]! }
  if (sqlType === "boolean") return { type: "tinyint(1)", collation: null }
  return { type: sqlType, collation: STRING_TYPE.test(sqlType) ? defaultCollation : null }
}

function drizzleShapes(tables: readonly MySqlTable[], database: string, defaultCollation: string): Record<string, TableShape> {
  return sortedRecord(tables.map((table): [string, TableShape] => {
    const config = getTableConfig(table)
    expect(config.schema).toBe(database)
    return [config.name, {
      columns: sortedRecord(config.columns.map((column): [string, ColumnShape] => {
        const value = column.default
        return [column.name, {
          ...drizzleColumnType(column.getSQLType(), defaultCollation),
          nullable: !column.notNull,
          default: value === undefined ? null : is(value, SQL) ? render(value) : typeof value === "boolean" ? (value ? "1" : "0") : String(value),
          generated: column.generated ? normalizeSqlExpression(`${render(column.generated.as as SQL)} ${column.generated.mode}`) : null,
          identity: (column as { autoIncrement?: boolean }).autoIncrement ? "auto_increment" : null,
        }]
      })),
      primaryKey: config.primaryKeys[0]?.columns.map((column) => column.name) ?? config.columns.filter((column) => column.primary).map((column) => column.name),
      uniques: sortedRecord([
        ...config.uniqueConstraints.map((unique): [string, string[]] => [unique.name!, unique.columns.map((column) => column.name)]),
        ...config.indexes.filter((index) => index.config.unique).map((index): [string, string[]] => [index.config.name, index.config.columns.map((column) => (column as { name: string }).name)]),
      ]),
      indexes: sortedRecord(config.indexes.filter((index) => !index.config.unique).map((index) => [index.config.name, { columns: index.config.columns.map((column) => (column as { name: string }).name), where: null }])),
      checks: sortedRecord(config.checks.map((check) => [check.name, normalizeSqlExpression(render(check.value))])),
      foreignKeys: sortedRecord(config.foreignKeys.map((key) => [key.getName(), "?"])),
    }]
  }))
}

const missingTable = (table: string) => `MySQL framework schema version table ${table} is missing; apply the reference migrations (missing: ${MYSQL_FRAMEWORK_MIGRATIONS.join(", ")})`

describe("MySQL framework schema matches the shipped reference migrations", () => {
  const admin = mysql.createPool({ uri: mysqlCertificationUrl(), connectionLimit: 2 })
  let pool: Pool
  let versionPool: Pool
  beforeAll(async () => {
    for (const database of [DATABASE, VERSION_DATABASE]) { await admin.query(`DROP DATABASE IF EXISTS \`${database}\``); await admin.query(`CREATE DATABASE \`${database}\``) }
    pool = poolFor(DATABASE)
    versionPool = poolFor(VERSION_DATABASE)
    await applyShipped(pool)
  })
  afterAll(async () => {
    await pool?.end(); await versionPool?.end()
    for (const database of [DATABASE, VERSION_DATABASE]) await admin.query(`DROP DATABASE IF EXISTS \`${database}\``)
    await admin.end()
  })

  it("declares every framework table, column, collation, key, index and check the migrations leave, and nothing else", async () => {
    const [[{ collation }]] = await pool.query("SELECT DEFAULT_COLLATION_NAME AS collation FROM information_schema.SCHEMATA WHERE SCHEMA_NAME = DATABASE()") as unknown as [[{ collation: string }]]
    const catalog = await catalogShapes(pool, DATABASE)
    const drizzle = drizzleShapes(Object.values(createMySqlFrameworkSchema({ database: DATABASE })), DATABASE, collation)
    expectSameTables(catalog, drizzle)
    expect(Object.keys(drizzle)).toHaveLength(17)
  })

  it("records every shipped migration in the schema version table, and re-applying 0007 is harmless", async () => {
    const shipped = (await readShippedMigrations("mysql")).map((migration) => migration.name.replace(/\.sql$/, ""))
    expect([...MYSQL_FRAMEWORK_MIGRATIONS]).toEqual(shipped)
    const last = (await readShippedMigrations("mysql")).at(-1)!
    for (const statement of statements(last.sql)) await pool.query(statement)
    expect((await rows(pool, "SELECT migration_id FROM xonava_schema_version ORDER BY migration_id", [])).map((row) => row.migration_id)).toEqual(shipped)
  })

  it("assertMySqlFrameworkSchemaVersion names a missing table, then missing rows, and passes once everything is recorded", async () => {
    await applyShipped(versionPool, 6)
    await expect(assertMySqlFrameworkSchemaVersion(versionPool)).rejects.toThrow(new ConfigurationError(missingTable("xonava_schema_version")))
    await expect(assertMySqlFrameworkSchemaVersion(admin, { database: VERSION_DATABASE })).rejects.toThrow(new ConfigurationError(missingTable(`${VERSION_DATABASE}.xonava_schema_version`)))

    const last = (await readShippedMigrations("mysql")).at(-1)!
    for (const statement of statements(last.sql)) await versionPool.query(statement)
    await expect(assertMySqlFrameworkSchemaVersion(versionPool)).resolves.toBeUndefined()
    await expect(assertMySqlFrameworkSchemaVersion(admin, { database: VERSION_DATABASE })).resolves.toBeUndefined()

    await versionPool.query("DELETE FROM xonava_schema_version WHERE migration_id IN ('0003_schedule_next_run_nullable', '0007_schema_version')")
    await expect(assertMySqlFrameworkSchemaVersion(versionPool)).rejects.toThrow(new ConfigurationError("MySQL framework schema is missing reference migrations: 0003_schedule_next_run_nullable, 0007_schema_version (not recorded in xonava_schema_version)"))

    for (const statement of statements(last.sql)) await versionPool.query(statement)
    await expect(assertMySqlFrameworkSchemaVersion(versionPool)).resolves.toBeUndefined()
    expect(await rows(versionPool, "SELECT COUNT(*) AS n FROM xonava_schema_version", [])).toEqual([{ n: MYSQL_FRAMEWORK_MIGRATIONS.length }])
  })

  it("runs as an opt-in startup check", async () => {
    await expect(runFrameworkStartupChecks([createMySqlFrameworkSchemaCheck(pool)])).resolves.toEqual(new Set(["framework-schema-version"]))
    await expect(runFrameworkStartupChecks([createMySqlFrameworkSchemaCheck(pool, { table: "absent_versions" })])).rejects.toThrow(new ConfigurationError(missingTable("absent_versions")))
  })
})
