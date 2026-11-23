import { Miniflare } from "miniflare"
import { is, SQL } from "drizzle-orm"
import { getTableConfig, SQLiteSyncDialect, type SQLiteTable } from "drizzle-orm/sqlite-core"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { runFrameworkStartupChecks } from "@xonava/core/bootstrap"
import { ConfigurationError } from "@xonava/core/domain"
import { assertD1FrameworkSchemaVersion, createD1FrameworkSchemaCheck, D1_IDEMPOTENCY_ASSERTION_CAPABILITY } from "@xonava/adapters/drizzle-d1"
import { createD1FrameworkSchema, D1_FRAMEWORK_MIGRATIONS } from "@xonava/adapters/drizzle-d1/schema"
import { applyShippedD1Migrations as applyShipped, d1MigrationStatements as statements } from "./frameworkMigrations.js"
import { expectSameTables, normalizeSqlExpression, readShippedMigrations, sortedRecord, type ColumnShape, type TableShape } from "../shared/frameworkSchemaShape.js"

/** Tables the reference migrations create for the @xonava/testing fixtures only; no store reads them, so the Drizzle schema omits them. */
// 0008 keeps the pre-0008 signal table (a published migration never drops a table); it is outside the schema the stores use.
// Tables a published migration kept: the signal table 0008 renamed, and the fixture progress table 0011 replaced (framework_j1_jobs stays in the schema as the deprecated jobFences).
const RETAINED_LEGACY = ["framework_workflow_signals_before_0008", "framework_job_progress"]
const FIXTURE_ONLY = ["framework_records", "framework_idempotency", "framework_outbox", "framework_audit", "framework_cache_generations", "framework_leases", "framework_finalizers", "framework_ev1_business_effects"]
/** Drizzle cannot declare triggers; these stay in reference migration 0001 (a custom drizzle-kit migration for drizzle-kit users). */
const TRIGGERS = ["framework_temporal_heads_initial", "framework_temporal_heads_transition"]
/** The ownership fence of the idempotency assertion table (0010) is a trigger Drizzle cannot declare either; the table's `idempotencyAssertionCapability` token stands for it. */
const ASSERTION_TRIGGER = { name: "idempotency_assertions_ownership_fence", tbl_name: "idempotency_assertions" }

type D1 = Awaited<ReturnType<Miniflare["getD1Database"]>>
type Row = Record<string, unknown>
const dialect = new SQLiteSyncDialect()
const render = (value: SQL) => dialect.sqlToQuery(value).sql
const all = async (db: D1, sql: string, ...values: unknown[]): Promise<Row[]> => (await db.prepare(sql).bind(...values).all()).results as Row[]

/** The CHECK expressions written into a CREATE TABLE statement (SQLite keeps no other record of them). */
function checkExpressions(createSql: string): string[] {
  const found: string[] = []
  for (const match of createSql.matchAll(/CHECK\s*\(/gi)) {
    const start = match.index + match[0].length - 1
    let depth = 0
    let end = start
    for (; end < createSql.length; end++) { if (createSql[end] === "(") depth++; else if (createSql[end] === ")" && --depth === 0) break }
    found.push(normalizeSqlExpression(createSql.slice(start, end + 1)))
  }
  return found.sort()
}

const foreignKey = (columns: readonly string[], table: string, foreignColumns: readonly string[], onDelete: string) => `(${columns.join(",")}) -> ${table}(${foreignColumns.join(",")}) on delete ${onDelete.toLowerCase()}`

async function catalogShapes(db: D1): Promise<Record<string, TableShape>> {
  const tables = (await all(db, "SELECT name, sql FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND name NOT LIKE '_cf_%'")).filter((row) => !FIXTURE_ONLY.includes(String(row.name)) && !RETAINED_LEGACY.includes(String(row.name)))
  const shapes: [string, TableShape][] = []
  for (const { name, sql } of tables) {
    const table = String(name)
    const columns = await all(db, `PRAGMA table_info('${table}')`)
    const indexes = (await all(db, `PRAGMA index_list('${table}')`)).filter((index) => index.origin !== "pk")
    const indexShapes: { name: string; unique: boolean; columns: string[]; where: string | null }[] = []
    for (const index of indexes) {
      const indexSql = String((await all(db, "SELECT sql FROM sqlite_master WHERE type = 'index' AND name = ?", index.name))[0]?.sql ?? "")
      const where = /\sWHERE\s(.*)$/is.exec(indexSql)?.[1]
      indexShapes.push({ name: String(index.name), unique: Number(index.unique) === 1, columns: (await all(db, `PRAGMA index_info('${String(index.name)}')`)).map((column) => String(column.name)), where: where === undefined ? null : normalizeSqlExpression(where) })
    }
    const keys = await all(db, `PRAGMA foreign_key_list('${table}')`)
    const pk = columns.filter((column) => Number(column.pk) > 0).sort((a, b) => Number(a.pk) - Number(b.pk))
    shapes.push([table, {
      columns: sortedRecord(columns.map((column): [string, ColumnShape] => [String(column.name), {
        type: String(column.type).toLowerCase(),
        // A non-INTEGER SQLite primary key accepts NULL unless declared NOT NULL; drizzle-kit declares it NOT NULL, which is stricter.
        nullable: Number(column.notnull) === 0 && Number(column.pk) === 0,
        default: column.dflt_value === null ? null : String(column.dflt_value), generated: null, identity: null,
      }])),
      primaryKey: pk.map((column) => String(column.name)),
      uniques: sortedRecord(indexShapes.filter((index) => index.unique).map((index) => [index.name, index.columns])),
      indexes: sortedRecord(indexShapes.filter((index) => !index.unique).map((index) => [index.name, { columns: index.columns, where: index.where }])),
      checks: sortedRecord(checkExpressions(String(sql)).map((expression) => [expression, expression])),
      foreignKeys: sortedRecord(keys.map((key) => { const value = foreignKey([String(key.from)], String(key.table), [String(key.to)], String(key.on_delete)); return [value, value] })),
    }])
  }
  return sortedRecord(shapes)
}

function drizzleShapes(tables: readonly SQLiteTable[]): Record<string, TableShape> {
  return sortedRecord(tables.map((table): [string, TableShape] => {
    const config = getTableConfig(table)
    return [config.name, {
      columns: sortedRecord(config.columns.map((column): [string, ColumnShape] => [column.name, {
        type: column.getSQLType().toLowerCase(), nullable: !column.notNull && !column.primary,
        default: column.default === undefined ? null : is(column.default, SQL) ? render(column.default) : typeof column.default === "string" ? `'${column.default}'` : String(column.default),
        generated: null, identity: null,
      }])),
      primaryKey: config.primaryKeys[0]?.columns.map((column) => column.name) ?? config.columns.filter((column) => column.primary).map((column) => column.name),
      uniques: sortedRecord(config.indexes.filter((index) => index.config.unique).map((index) => [index.config.name, index.config.columns.map((column) => (column as { name: string }).name)])),
      indexes: sortedRecord(config.indexes.filter((index) => !index.config.unique).map((index) => [index.config.name, { columns: index.config.columns.map((column) => (column as { name: string }).name), where: index.config.where ? normalizeSqlExpression(render(index.config.where)) : null }])),
      checks: sortedRecord(config.checks.map((check) => { const value = normalizeSqlExpression(render(check.value)); return [value, value] })),
      foreignKeys: sortedRecord(config.foreignKeys.map((key) => {
        const reference = key.reference()
        const value = foreignKey(reference.columns.map((column) => column.name), getTableConfig(reference.foreignTable).name, reference.foreignColumns.map((column) => column.name), key.onDelete ?? "no action")
        return [value, value]
      })),
    }]
  }))
}

const missingTable = `D1 framework schema version table xonava_schema_version is missing; apply the reference migrations (missing: ${D1_FRAMEWORK_MIGRATIONS.join(", ")})`

describe("D1 framework schema matches the shipped reference migrations", () => {
  const mf = new Miniflare({ modules: true, script: "export default { fetch() { return new Response(null) } }", compatibilityDate: "2025-09-01", d1Databases: { DB: "framework-schema", VERSIONS: "framework-schema-version" } })
  let db: D1
  let versions: D1
  let skipped: string[] = []
  beforeAll(async () => {
    db = await mf.getD1Database("DB")
    versions = await mf.getD1Database("VERSIONS")
    skipped = await applyShipped(db)
  })
  afterAll(async () => { await mf.dispose() })

  it("skips only the statements on the deployment-owned jobs and schedules tables", () => {
    expect(skipped).toEqual([
      "CREATE INDEX IF NOT EXISTS jobs_partition_head_idx ON jobs (partition_key, scope, tenant_id, status) WHERE partition_key IS NOT NULL;",
      "ALTER TABLE jobs ADD COLUMN scope_key TEXT;",
      "ALTER TABLE schedules ADD COLUMN scope_key TEXT;",
      "ALTER TABLE schedules ADD COLUMN failure_count INTEGER NOT NULL DEFAULT 0;",
      "ALTER TABLE jobs ADD COLUMN authority TEXT;",
      "ALTER TABLE schedules ADD COLUMN authority TEXT;",
    ])
  })

  it("declares every framework table, column, key, index, foreign key and check the migrations create, and nothing else", async () => {
    const catalog = await catalogShapes(db)
    const drizzle = drizzleShapes(Object.values(createD1FrameworkSchema()))
    expectSameTables(catalog, drizzle)
    expect(Object.keys(drizzle)).toHaveLength(20)
  })

  it("leaves only the temporal triggers and the idempotency ownership fence to the reference migrations", async () => {
    expect((await all(db, "SELECT name, tbl_name FROM sqlite_master WHERE type = 'trigger' ORDER BY name"))).toEqual([...TRIGGERS.map((name) => ({ name, tbl_name: "framework_temporal_heads" })), ASSERTION_TRIGGER].sort((a, b) => a.name.localeCompare(b.name)))
  })

  it("marks the assertion table with the adapter-owned ownership fence capability", () => {
    expect((createD1FrameworkSchema().idempotencyAssertions as unknown as { idempotencyAssertionCapability: unknown }).idempotencyAssertionCapability).toBe(D1_IDEMPOTENCY_ASSERTION_CAPABILITY)
  })

  it("keeps the shapes after 0010 is applied again", async () => {
    const file = (await readShippedMigrations("d1")).find((migration) => migration.name === "0010_remaining_framework_tables.sql")!
    for (const statement of statements(file.sql)) await db.exec(statement)
    expectSameTables(await catalogShapes(db), drizzleShapes(Object.values(createD1FrameworkSchema())))
  })

  it("records every shipped migration in the schema version table", async () => {
    const shipped = (await readShippedMigrations("d1")).map((migration) => migration.name.replace(/\.sql$/, ""))
    expect([...D1_FRAMEWORK_MIGRATIONS]).toEqual(shipped)
    expect((await all(db, "SELECT migration_id FROM xonava_schema_version ORDER BY migration_id")).map((row) => row.migration_id)).toEqual(shipped)
  })

  it("assertD1FrameworkSchemaVersion names a missing table, then missing rows, and passes once everything is recorded", async () => {
    await applyShipped(versions, 5)
    await expect(assertD1FrameworkSchemaVersion(versions)).rejects.toThrow(new ConfigurationError(missingTable))

    // The version migration and every later file (each records itself; 0007's column change has no schedules table here).
    await applyShipped(versions, Number.POSITIVE_INFINITY, 5)
    await expect(assertD1FrameworkSchemaVersion(versions)).resolves.toBeUndefined()

    await versions.exec("DELETE FROM xonava_schema_version WHERE migration_id IN ('0004_lease_records', '0006_schema_version')")
    await expect(assertD1FrameworkSchemaVersion(versions)).rejects.toThrow(new ConfigurationError("D1 framework schema is missing reference migrations: 0004_lease_records, 0006_schema_version (not recorded in xonava_schema_version)"))

    const versionFile = (await readShippedMigrations("d1")).find((migration) => migration.name === "0006_schema_version.sql")!
    const before = await all(versions, "SELECT applied_at_ms FROM xonava_schema_version WHERE migration_id = '0001_framework'")
    for (const statement of statements(versionFile.sql)) await versions.exec(statement)
    await expect(assertD1FrameworkSchemaVersion(versions)).resolves.toBeUndefined()
    expect(await all(versions, "SELECT applied_at_ms FROM xonava_schema_version WHERE migration_id = '0001_framework'")).toEqual(before)
    expect(await all(versions, "SELECT COUNT(*) AS n FROM xonava_schema_version")).toEqual([{ n: D1_FRAMEWORK_MIGRATIONS.length }])
  })

  it("runs as a startup check", async () => {
    await expect(runFrameworkStartupChecks([createD1FrameworkSchemaCheck(db)])).resolves.toEqual(new Set(["framework-schema-version"]))
    await expect(runFrameworkStartupChecks([createD1FrameworkSchemaCheck(db, { table: "absent_versions" })])).rejects.toThrow(new ConfigurationError(missingTable.replace("table xonava_schema_version", "table absent_versions")))
  })
})
