import { getTableConfig as pgConfig, type PgTable } from "drizzle-orm/pg-core"
import { getTableConfig as mysqlConfig, type MySqlTable } from "drizzle-orm/mysql-core"
import { getTableConfig as sqliteConfig, type SQLiteTable } from "drizzle-orm/sqlite-core"
import { describe, expect, it } from "vitest"
import { ConfigurationError } from "@xonava/core/domain"
import { assertD1FrameworkSchemaColumns, assertD1FrameworkSchemaVersion, createD1FrameworkSchemaCheck, createD1SchemaGuard, type D1SchemaVersionDatabase } from "../drizzle-d1/frameworkSchemaVersion"
import { createD1FrameworkSchema, D1_FRAMEWORK_MIGRATIONS } from "../drizzle-d1/schema/frameworkSchema"
import { assertMySqlFrameworkSchemaColumns, assertMySqlFrameworkSchemaVersion, createMySqlFrameworkSchemaCheck, createMySqlSchemaGuard, type MySqlSchemaVersionClient } from "../drizzle-mysql/frameworkSchemaVersion"
import { createMySqlFrameworkSchema, MYSQL_FRAMEWORK_MIGRATIONS } from "../drizzle-mysql/schema/frameworkSchema"
import { assertPgFrameworkSchemaColumns, assertPgFrameworkSchemaVersion, type PgSchemaVersionClient } from "../drizzle-pg/frameworkSchemaVersion"
import { createPgFrameworkSchema, PG_FRAMEWORK_MIGRATIONS } from "../drizzle-pg/schema/frameworkSchema"

interface CatalogColumn { table: string; column: string; type: string; notNull: boolean; primaryKey: boolean }
type Edit = (columns: CatalogColumn[]) => CatalogColumn[]

function columnsOf(tables: readonly { name: string; columns: readonly { name: string; getSQLType(): string; notNull: boolean; primary: boolean }[]; primaryKeys: readonly { columns: readonly { name: string }[] }[] }[]): CatalogColumn[] {
  return tables.flatMap((config) => {
    const keys = new Set([...config.columns.filter((column) => column.primary).map((column) => column.name), ...(config.primaryKeys[0]?.columns.map((column) => column.name) ?? [])])
    return config.columns.map((column) => ({ table: config.name, column: column.name, type: column.getSQLType(), notNull: column.notNull || keys.has(column.name), primaryKey: keys.has(column.name) }))
  })
}
const withoutColumn = (table: string, column: string): Edit => (columns) => columns.filter((item) => !(item.table === table && item.column === column))
const withoutTable = (table: string): Edit => (columns) => columns.filter((item) => item.table !== table)
const changed = (table: string, column: string, change: Partial<CatalogColumn>): Edit => (columns) => columns.map((item) => item.table === table && item.column === column ? { ...item, ...change } : item)
const DEFAULT_EDITS: readonly { name: string; edit: Edit; message: (database: string) => string }[] = [
  { name: "a dropped column", edit: withoutColumn("schedules", "last_error"), message: (db) => `${db} framework schema differs from the shipped schema (missing columns: schedules.last_error). Fix: apply the reference migrations, or correct the datasource configuration.` },
  { name: "a dropped table", edit: withoutTable("schedules"), message: (db) => `${db} framework schema differs from the shipped schema (missing tables: schedules). Fix: apply the reference migrations, or correct the datasource configuration.` },
  { name: "a changed type", edit: changed("schedules", "last_error", { type: "interval" }), message: (db) => `${db} framework schema differs from the shipped schema (column types differ: schedules.last_error). Fix: apply the reference migrations, or correct the datasource configuration.` },
  { name: "a changed nullability", edit: changed("schedules", "last_error", { notNull: true }), message: (db) => `${db} framework schema differs from the shipped schema (column nullability differs: schedules.last_error). Fix: apply the reference migrations, or correct the datasource configuration.` },
  { name: "a lost primary key", edit: changed("schedules", "id", { primaryKey: false }), message: (db) => `${db} framework schema differs from the shipped schema (primary keys differ: schedules). Fix: apply the reference migrations, or correct the datasource configuration.` },
]
const expectMessage = async (promise: Promise<unknown>, message: string) => {
  const error = await promise.then(() => undefined, (caught: unknown) => caught)
  expect(error).toBeInstanceOf(ConfigurationError)
  expect((error as Error).message).toContain(message)
}

// ---- PostgreSQL
const pgTables = (schema?: string, tables?: Record<string, string>) => Object.values(createPgFrameworkSchema({ ...(schema === undefined ? {} : { schema }), ...(tables === undefined ? {} : { tables }) })).map((table) => pgConfig(table as PgTable))
const pgLiveType = (type: string) => type.toUpperCase().replace(/^VARCHAR/, "CHARACTER VARYING").replace(/^TIMESTAMP\(\d\)/, "TIMESTAMP")
function pgClient(columns: CatalogColumn[], seen: { text: string; values: unknown[] | undefined }[] = []): PgSchemaVersionClient {
  return {
    async query(text, values) {
      seen.push({ text, values })
      if (text.startsWith("SELECT to_regclass")) return { rows: [{ present: true }] }
      if (text.includes("pg_attribute")) return { rows: columns.map((item) => ({ table_name: item.table, column_name: item.column, type: pgLiveType(item.type), not_null: item.notNull, primary_key: item.primaryKey })) }
      return { rows: PG_FRAMEWORK_MIGRATIONS.map((migration_id) => ({ migration_id })) }
    },
  }
}

describe("PostgreSQL column comparison", () => {
  const intact = columnsOf(pgTables())
  it("passes the catalog of the shipped schema, in any type case and with extra live columns", async () => {
    await expect(assertPgFrameworkSchemaColumns(pgClient([...intact, { table: "mine", column: "x", type: "text", notNull: false, primaryKey: false }]))).resolves.toBeUndefined()
  })
  it.each(DEFAULT_EDITS)("reports $name", async ({ edit, message }) => {
    await expectMessage(assertPgFrameworkSchemaColumns(pgClient(edit(intact))), message("PostgreSQL"))
  })
  it("queries the requested schema, and only when columns is on", async () => {
    const seen: { text: string; values: unknown[] | undefined }[] = []
    await assertPgFrameworkSchemaColumns(pgClient(columnsOf(pgTables("app")), seen), { schema: "app" })
    expect(seen).toHaveLength(1)
    expect(seen[0]!.values).toEqual(["app"])
    const without: { text: string; values: unknown[] | undefined }[] = []
    await assertPgFrameworkSchemaVersion(pgClient(intact, without))
    expect(without.some((entry) => entry.text.includes("pg_attribute"))).toBe(false)
    const withColumns: { text: string; values: unknown[] | undefined }[] = []
    await assertPgFrameworkSchemaVersion(pgClient(intact, withColumns), { columns: true })
    expect(withColumns.some((entry) => entry.text.includes("pg_attribute"))).toBe(true)
    await expectMessage(assertPgFrameworkSchemaVersion(pgClient(withoutColumn("schedules", "last_error")(intact)), { columns: true }), "PostgreSQL framework schema differs from the shipped schema (missing columns: schedules.last_error). Fix: apply the reference migrations, or correct the datasource configuration.")
  })
  it("compares renamed tables and a renamed version table", async () => {
    const renamed = columnsOf(pgTables("app", { schedules: "my_schedules", schemaVersion: "my_version" }))
    await expect(assertPgFrameworkSchemaColumns(pgClient(renamed), { schema: "app", tables: { schedules: "my_schedules" }, table: "my_version" })).resolves.toBeUndefined()
    await expectMessage(assertPgFrameworkSchemaColumns(pgClient(renamed), { schema: "app" }), "PostgreSQL framework schema differs from the shipped schema (missing tables: schedules, xonava_schema_version). Fix: apply the reference migrations, or correct the datasource configuration.")
  })
  it("ignores sizes and precisions in the live type", async () => {
    const timestamp = intact.find((item) => item.type.toLowerCase().startsWith("timestamp"))!
    await expect(assertPgFrameworkSchemaColumns(pgClient(changed(timestamp.table, timestamp.column, { type: "timestamp(3) with time zone" })(intact)))).resolves.toBeUndefined()
    await expect(assertPgFrameworkSchemaColumns(pgClient(changed(timestamp.table, timestamp.column, { type: "timestamp ( 6 ) with time zone" })(intact)))).resolves.toBeUndefined()
    await expect(assertPgFrameworkSchemaColumns(pgClient(changed(timestamp.table, timestamp.column, { type: "numeric(10,2)" })(intact)))).rejects.toThrow(ConfigurationError)
  })
  it("rejects unsafe names before querying", async () => {
    await expectMessage(assertPgFrameworkSchemaColumns(pgClient(intact), { schema: "a;b" }), "Unsafe PostgreSQL schema name")
    await expectMessage(assertPgFrameworkSchemaColumns(pgClient(intact), { table: "a-b" }), "Unsafe PostgreSQL table name")
  })
})

// ---- MySQL
const mysqlTables = (database?: string, tables?: Record<string, string>) => Object.values(createMySqlFrameworkSchema({ ...(database === undefined ? {} : { database }), ...(tables === undefined ? {} : { tables }) })).map((table) => mysqlConfig(table as MySqlTable))
function mysqlClient(columns: CatalogColumn[], seen: { sql: string; values: unknown[] | undefined }[] = []): MySqlSchemaVersionClient {
  return {
    async query(sql, values) {
      seen.push({ sql, values })
      if (sql.includes("information_schema.TABLES")) return [[{ present: 1 }]]
      if (sql.includes("information_schema.COLUMNS")) return [columns.map((item) => ({ table_name: item.table, column_name: item.column, column_type: item.type.toUpperCase(), is_nullable: item.notNull ? "NO" : "YES", column_key: item.primaryKey ? "PRI" : "" }))]
      return [MYSQL_FRAMEWORK_MIGRATIONS.map((migration_id) => ({ migration_id }))]
    },
  }
}

describe("MySQL column comparison", () => {
  const intact = columnsOf(mysqlTables())
  const edits = DEFAULT_EDITS.map((entry) => entry.name === "a changed type" ? { ...entry, edit: changed("schedules", "last_error", { type: "json" }) } : entry)
  it("passes the catalog of the shipped schema, in any type case and with extra live columns", async () => {
    await expect(assertMySqlFrameworkSchemaColumns(mysqlClient([...intact, { table: "mine", column: "x", type: "text", notNull: false, primaryKey: false }]))).resolves.toBeUndefined()
  })
  it.each(edits)("reports $name", async ({ edit, message }) => {
    await expectMessage(assertMySqlFrameworkSchemaColumns(mysqlClient(edit(intact))), message("MySQL"))
  })
  it("reads the named database, and only when columns is on", async () => {
    const seen: { sql: string; values: unknown[] | undefined }[] = []
    await assertMySqlFrameworkSchemaColumns(mysqlClient(columnsOf(mysqlTables("app")), seen), { database: "app" })
    expect(seen).toHaveLength(1)
    expect(seen[0]!.values).toEqual(["app"])
    const none: { sql: string; values: unknown[] | undefined }[] = []
    await assertMySqlFrameworkSchemaColumns(mysqlClient(intact, none))
    expect(none[0]!.values).toEqual([null])
    const without: { sql: string; values: unknown[] | undefined }[] = []
    await assertMySqlFrameworkSchemaVersion(mysqlClient(intact, without))
    expect(without.some((entry) => entry.sql.includes("information_schema.COLUMNS"))).toBe(false)
    await expectMessage(assertMySqlFrameworkSchemaVersion(mysqlClient(withoutColumn("schedules", "last_error")(intact)), { columns: true }), "MySQL framework schema differs from the shipped schema (missing columns: schedules.last_error). Fix: apply the reference migrations, or correct the datasource configuration.")
  })
  it("treats boolean as tinyint(1) and integer as int, and compares sizes", async () => {
    const boolean = intact.find((item) => item.type.toLowerCase().startsWith("tinyint") || item.type.toLowerCase() === "boolean")
    if (boolean !== undefined) await expect(assertMySqlFrameworkSchemaColumns(mysqlClient(changed(boolean.table, boolean.column, { type: "tinyint(1)" })(intact)))).resolves.toBeUndefined()
    const sized = intact.find((item) => /^varchar\(\d+\)/i.test(item.type))!
    await expectMessage(assertMySqlFrameworkSchemaColumns(mysqlClient(changed(sized.table, sized.column, { type: "varchar(7)" })(intact))), `MySQL framework schema differs from the shipped schema (column types differ: ${sized.table}.${sized.column}). Fix: apply the reference migrations, or correct the datasource configuration.`)
  })
  it("compares renamed tables and a renamed version table", async () => {
    const renamed = columnsOf(mysqlTables("app", { schedules: "my_schedules", schemaVersion: "my_version" }))
    await expect(assertMySqlFrameworkSchemaColumns(mysqlClient(renamed), { database: "app", tables: { schedules: "my_schedules" }, table: "my_version" })).resolves.toBeUndefined()
    await expectMessage(assertMySqlFrameworkSchemaColumns(mysqlClient(renamed), { database: "app" }), "MySQL framework schema differs from the shipped schema (missing tables: schedules, xonava_schema_version). Fix: apply the reference migrations, or correct the datasource configuration.")
  })
  it("rejects unsafe names before querying", async () => {
    await expectMessage(assertMySqlFrameworkSchemaColumns(mysqlClient(intact), { database: "a;b" }), "Unsafe MySQL database name")
    await expectMessage(assertMySqlFrameworkSchemaColumns(mysqlClient(intact), { table: "a-b" }), "Unsafe MySQL table name")
  })
})

// ---- D1
const d1Tables = (tables?: Record<string, string>) => Object.values(createD1FrameworkSchema(tables === undefined ? {} : { tables })).map((table) => sqliteConfig(table as SQLiteTable))
function d1Database(columns: CatalogColumn[], seen: { sql: string; values: unknown[] }[] = []): D1SchemaVersionDatabase {
  return {
    prepare(sql) {
      return {
        bind(...values) {
          return {
            async all() {
              seen.push({ sql, values })
              if (sql.includes("sqlite_master")) return { results: [{ name: values[0] }] }
              if (sql.includes("pragma_table_info")) {
                const table = /pragma_table_info\('(\w+)'\)/.exec(sql)![1]
                return { results: columns.filter((item) => item.table === table).map((item) => ({ name: item.column, type: item.type.toUpperCase(), not_null: item.notNull ? 1 : 0, pk: item.primaryKey ? 1 : 0 })) }
              }
              return { results: D1_FRAMEWORK_MIGRATIONS.map((migration_id) => ({ migration_id })) }
            },
          }
        },
      }
    },
  }
}

describe("D1 column comparison", () => {
  const intact = columnsOf(d1Tables())
  const target = (edit: Edit): Edit => edit
  const edits = DEFAULT_EDITS.map((entry) => entry.name === "a changed type" ? { ...entry, edit: changed("schedules", "last_error", { type: "blob" }) } : entry)
  it("passes the catalog of the shipped schema, in any type case and with extra live columns", async () => {
    await expect(assertD1FrameworkSchemaColumns(d1Database([...intact, { table: "schedules", column: "extra", type: "text", notNull: false, primaryKey: false }]))).resolves.toBeUndefined()
  })
  it.each(edits)("reports $name", async ({ edit, message }) => {
    await expectMessage(assertD1FrameworkSchemaColumns(d1Database(target(edit)(intact))), message("D1"))
  })
  it("ignores nullability of primary key columns, which SQLite does not report as NOT NULL", async () => {
    await expect(assertD1FrameworkSchemaColumns(d1Database(changed("schedules", "id", { notNull: false })(intact)))).resolves.toBeUndefined()
  })
  it("reads the catalog only when columns is on", async () => {
    const without: { sql: string; values: unknown[] }[] = []
    await assertD1FrameworkSchemaVersion(d1Database(intact, without))
    expect(without.some((entry) => entry.sql.includes("pragma_table_info"))).toBe(false)
    const withColumns: { sql: string; values: unknown[] }[] = []
    await assertD1FrameworkSchemaVersion(d1Database(intact, withColumns), { columns: true })
    expect(withColumns.some((entry) => entry.sql.includes("pragma_table_info"))).toBe(true)
    await expectMessage(assertD1FrameworkSchemaVersion(d1Database(withoutColumn("schedules", "last_error")(intact)), { columns: true }), "D1 framework schema differs from the shipped schema (missing columns: schedules.last_error). Fix: apply the reference migrations, or correct the datasource configuration.")
  })
  it("compares renamed tables and a renamed version table", async () => {
    const renamed = columnsOf(d1Tables({ schedules: "my_schedules", schemaVersion: "my_version" }))
    await expect(assertD1FrameworkSchemaColumns(d1Database(renamed), { tables: { schedules: "my_schedules" }, table: "my_version" })).resolves.toBeUndefined()
    await expectMessage(assertD1FrameworkSchemaColumns(d1Database(renamed)), "D1 framework schema differs from the shipped schema (missing tables: schedules, xonava_schema_version). Fix: apply the reference migrations, or correct the datasource configuration.")
  })
  it("rejects unsafe names before querying", async () => {
    await expectMessage(assertD1FrameworkSchemaColumns(d1Database(intact), { table: "a-b" }), "Unsafe D1 table name")
  })
})

describe("MySQL and D1 checks and guards", () => {
  const behind = (database: string) => `framework schema check failed for datasource reporting: ${database} framework schema differs from the shipped schema (missing columns: schedules.last_error). Fix: for datasource reporting, apply the reference migrations, or correct the datasource configuration.`
  it("key the check per datasource, and the legacy key without one", () => {
    expect(createMySqlFrameworkSchemaCheck(mysqlClient([]), { datasourceKey: "reporting" }).key).toBe("framework-schema-version:reporting")
    expect(createMySqlFrameworkSchemaCheck(mysqlClient([])).key).toBe("framework-schema-version")
    expect(createD1FrameworkSchemaCheck(d1Database([]), { datasourceKey: "reporting" }).key).toBe("framework-schema-version:reporting")
    expect(createD1FrameworkSchemaCheck(d1Database([])).key).toBe("framework-schema-version")
  })
  it("MySQL guard names the datasource, fails closed, then passes and stays quiet", async () => {
    let columns = withoutColumn("schedules", "last_error")(columnsOf(mysqlTables()))
    const seen: { sql: string; values: unknown[] | undefined }[] = []
    const client: MySqlSchemaVersionClient = { query: (sql, values) => mysqlClient(columns, seen).query(sql, values) }
    const guard = createMySqlSchemaGuard(client, { datasourceKey: "reporting", columns: true })
    expect(guard.datasourceKey).toBe("reporting")
    await expectMessage(guard.assert(), behind("MySQL"))
    await expectMessage(guard.assert(), behind("MySQL"))
    columns = columnsOf(mysqlTables())
    await expect(guard.assert()).resolves.toBeUndefined()
    const queries = seen.length
    await expect(guard.assert()).resolves.toBeUndefined()
    expect(seen).toHaveLength(queries)
    expect(createMySqlSchemaGuard(client).datasourceKey).toBeUndefined()
  })
  it("D1 guard names the datasource, fails closed, then passes and stays quiet", async () => {
    let columns = withoutColumn("schedules", "last_error")(columnsOf(d1Tables()))
    const seen: { sql: string; values: unknown[] }[] = []
    const database: D1SchemaVersionDatabase = { prepare: (sql) => d1Database(columns, seen).prepare(sql) }
    const guard = createD1SchemaGuard(database, { datasourceKey: "reporting", columns: true })
    expect(guard.datasourceKey).toBe("reporting")
    await expectMessage(guard.assert(), behind("D1"))
    await expectMessage(guard.assert(), behind("D1"))
    columns = columnsOf(d1Tables())
    await expect(guard.assert()).resolves.toBeUndefined()
    const queries = seen.length
    await expect(guard.assert()).resolves.toBeUndefined()
    expect(seen).toHaveLength(queries)
    expect(createD1SchemaGuard(database).datasourceKey).toBeUndefined()
  })
})
