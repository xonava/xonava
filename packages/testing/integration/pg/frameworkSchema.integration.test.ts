import pg from "pg"
import { is, SQL } from "drizzle-orm"
import { getTableConfig, PgDialect, type PgTable } from "drizzle-orm/pg-core"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { runFrameworkStartupChecks } from "@xonava/core/bootstrap"
import { ConfigurationError } from "@xonava/core/domain"
import { assertPgFrameworkSchemaVersion, createPgFrameworkSchemaCheck } from "@xonava/adapters/drizzle-pg"
import { createPgFrameworkSchema, PG_FRAMEWORK_MIGRATIONS } from "@xonava/adapters/drizzle-pg/schema"
import { pgCertificationUrl } from "./database.js"
import { expectSameTables, normalizeSqlExpression, readShippedMigrations, sortedRecord, type ColumnShape, type TableShape } from "../shared/frameworkSchemaShape.js"

// Own schemas: other suites use the same server concurrently. The shipped files are written against `framework_test`.
const SCHEMA = "eq_framework_schema"
const VERSION_SCHEMA = "eq_framework_version"
/** Tables the reference migrations create for the @xonava/testing fixtures only; no store reads them, so the Drizzle schema omits them. */
const FIXTURE_ONLY = ["records", "idempotency", "outbox", "audit", "cache_generations", "leases", "finalizers", "ev1_business_effects", "j1_jobs"]
/** The fixture's `job_progress -> j1_jobs` key: deployments fence progress on their own jobs table, so the Drizzle schema has no such key. */
const FIXTURE_ONLY_FOREIGN_KEYS = ["job_progress_job_id_fkey"]

const dialect = new PgDialect()
const render = (value: SQL) => dialect.sqlToQuery(value).sql

async function applyShipped(pool: pg.Pool, schema: string, upTo = Number.POSITIVE_INFINITY): Promise<void> {
  for (const migration of await readShippedMigrations("postgres")) if (Number.parseInt(migration.name, 10) <= upTo) await pool.query(migration.sql.replaceAll("framework_test", schema))
}

async function catalogShapes(pool: pg.Pool, schema: string): Promise<Record<string, TableShape>> {
  const tables = (await pool.query<{ table_name: string }>("SELECT table_name FROM information_schema.tables WHERE table_schema = $1 AND table_type = 'BASE TABLE'", [schema])).rows.map((row) => row.table_name).filter((name) => !FIXTURE_ONLY.includes(name))
  const shapes: [string, TableShape][] = []
  for (const table of tables) {
    const oid = `"${schema}"."${table}"`
    const columns = (await pool.query("SELECT column_name, data_type, is_nullable, column_default, is_identity, identity_generation, is_generated, generation_expression FROM information_schema.columns WHERE table_schema = $1 AND table_name = $2", [schema, table])).rows
    const indexes = (await pool.query(`SELECT c.relname AS name, i.indisunique AS unique, i.indisprimary AS primary, pg_get_expr(i.indpred, i.indrelid) AS predicate,
        ARRAY(SELECT a.attname::text FROM unnest(i.indkey) WITH ORDINALITY AS k(attnum, n) JOIN pg_attribute a ON a.attrelid = i.indrelid AND a.attnum = k.attnum ORDER BY k.n) AS columns
      FROM pg_index i JOIN pg_class c ON c.oid = i.indexrelid WHERE i.indrelid = $1::regclass`, [oid])).rows
    const constraints = (await pool.query("SELECT conname, contype, pg_get_constraintdef(oid) AS definition FROM pg_constraint WHERE conrelid = $1::regclass AND contype IN ('c', 'f')", [oid])).rows
    shapes.push([table, {
      columns: sortedRecord(columns.map((column): [string, ColumnShape] => [column.column_name, {
        type: column.data_type, nullable: column.is_nullable === "YES", default: column.column_default,
        generated: column.is_generated === "ALWAYS" ? normalizeSqlExpression(`${column.generation_expression} stored`) : null,
        identity: column.is_identity === "YES" ? String(column.identity_generation).toLowerCase() : null,
      }])),
      primaryKey: indexes.find((index) => index.primary)?.columns ?? [],
      uniques: sortedRecord(indexes.filter((index) => index.unique && !index.primary).map((index) => [index.name, index.columns])),
      indexes: sortedRecord(indexes.filter((index) => !index.unique).map((index) => [index.name, { columns: index.columns, where: index.predicate === null ? null : normalizeSqlExpression(index.predicate) }])),
      checks: sortedRecord(constraints.filter((constraint) => constraint.contype === "c").map((constraint) => [constraint.conname, constraint.definition])),
      foreignKeys: sortedRecord(constraints.filter((constraint) => constraint.contype === "f" && !FIXTURE_ONLY_FOREIGN_KEYS.includes(constraint.conname)).map((constraint) => [constraint.conname, normalizeSqlExpression(String(constraint.definition).replace(`${schema}.`, ""))])),
    }])
  }
  return sortedRecord(shapes)
}

/**
 * The shape of each Drizzle table. CHECK expressions are normalized by PostgreSQL itself: each Drizzle check is added to an empty
 * copy of the migrated table and read back with pg_get_constraintdef, so `kind IN (...)` and `kind = ANY (ARRAY[...])` compare equal.
 */
async function drizzleShapes(pool: pg.Pool, schema: string, tables: readonly PgTable[]): Promise<Record<string, TableShape>> {
  const shapes: [string, TableShape][] = []
  for (const table of tables) {
    const config = getTableConfig(table)
    expect(config.schema).toBe(schema)
    const checks: [string, string][] = []
    if (config.checks.length > 0) {
      const client = await pool.connect()
      try {
        await client.query("BEGIN")
        await client.query(`CREATE TEMP TABLE check_probe (LIKE "${schema}"."${config.name}") ON COMMIT DROP`)
        for (const check of config.checks) await client.query(`ALTER TABLE check_probe ADD CONSTRAINT "${check.name}" CHECK (${render(check.value)})`)
        const rows = (await client.query("SELECT conname, pg_get_constraintdef(oid) AS definition FROM pg_constraint WHERE conrelid = 'check_probe'::regclass AND contype = 'c'")).rows
        for (const row of rows) checks.push([row.conname, row.definition])
      } finally { await client.query("ROLLBACK"); client.release() }
    }
    shapes.push([config.name, {
      columns: sortedRecord(config.columns.map((column): [string, ColumnShape] => [column.name, {
        type: column.getSQLType(), nullable: !column.notNull,
        default: column.default === undefined ? null : is(column.default, SQL) ? render(column.default) : String(column.default),
        generated: column.generated ? normalizeSqlExpression(`${render(column.generated.as as SQL)} stored`) : null,
        identity: column.generatedIdentity ? column.generatedIdentity.type : null,
      }])),
      primaryKey: config.primaryKeys[0]?.columns.map((column) => column.name) ?? config.columns.filter((column) => column.primary).map((column) => column.name),
      uniques: sortedRecord([
        ...config.uniqueConstraints.map((unique): [string, string[]] => [unique.name!, unique.columns.map((column) => column.name)]),
        ...config.indexes.filter((index) => index.config.unique).map((index): [string, string[]] => [index.config.name!, index.config.columns.map((column) => (column as { name: string }).name)]),
      ]),
      indexes: sortedRecord(config.indexes.filter((index) => !index.config.unique).map((index) => [index.config.name!, { columns: index.config.columns.map((column) => (column as { name: string }).name), where: index.config.where ? normalizeSqlExpression(render(index.config.where)) : null }])),
      checks: sortedRecord(checks),
      foreignKeys: sortedRecord(config.foreignKeys.map((key) => {
        const reference = key.reference()
        const target = getTableConfig(reference.foreignTable).name
        return [key.getName(), normalizeSqlExpression(`FOREIGN KEY (${reference.columns.map((column) => column.name).join(", ")}) REFERENCES ${target}(${reference.foreignColumns.map((column) => column.name).join(", ")})${key.onDelete && key.onDelete !== "no action" ? ` ON DELETE ${key.onDelete}` : ""}`)]
      })),
    }])
  }
  return sortedRecord(shapes)
}

const missingTable = (schema: string) => `PostgreSQL framework schema version table ${schema}.xonava_schema_version is missing; apply the reference migrations (missing: ${PG_FRAMEWORK_MIGRATIONS.join(", ")})`

describe("PostgreSQL framework schema matches the shipped reference migrations", () => {
  const pool = new pg.Pool({ connectionString: pgCertificationUrl(), max: 4 })
  beforeAll(async () => {
    for (const schema of [SCHEMA, VERSION_SCHEMA]) await pool.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`)
    await applyShipped(pool, SCHEMA)
  })
  afterAll(async () => {
    for (const schema of [SCHEMA, VERSION_SCHEMA]) await pool.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`)
    await pool.end()
  })

  it("declares every framework table, column, key, index and check the migrations create, and nothing else", async () => {
    const catalog = await catalogShapes(pool, SCHEMA)
    const drizzle = await drizzleShapes(pool, SCHEMA, Object.values(createPgFrameworkSchema({ schema: SCHEMA })))
    expectSameTables(catalog, drizzle)
    expect(Object.keys(drizzle)).toHaveLength(11)
  })

  it("keeps the shapes after the migrations are re-applied", async () => {
    await applyShipped(pool, SCHEMA)
    expectSameTables(await catalogShapes(pool, SCHEMA), await drizzleShapes(pool, SCHEMA, Object.values(createPgFrameworkSchema({ schema: SCHEMA }))))
  })

  it("records every shipped migration in the schema version table", async () => {
    const shipped = (await readShippedMigrations("postgres")).map((migration) => migration.name.replace(/\.sql$/, ""))
    expect([...PG_FRAMEWORK_MIGRATIONS]).toEqual(shipped)
    expect((await pool.query(`SELECT migration_id FROM ${SCHEMA}.xonava_schema_version ORDER BY migration_id`)).rows.map((row) => row.migration_id)).toEqual(shipped)
  })

  it("assertPgFrameworkSchemaVersion names a missing table, then missing rows, and passes once everything is recorded", async () => {
    await applyShipped(pool, VERSION_SCHEMA, 5)
    const error = await assertPgFrameworkSchemaVersion(pool, { schema: VERSION_SCHEMA }).catch((caught: unknown) => caught)
    expect(error).toBeInstanceOf(ConfigurationError)
    expect((error as Error).message).toBe(missingTable(VERSION_SCHEMA))

    await applyShipped(pool, VERSION_SCHEMA)
    await expect(assertPgFrameworkSchemaVersion(pool, { schema: VERSION_SCHEMA })).resolves.toBeUndefined()

    await pool.query(`DELETE FROM ${VERSION_SCHEMA}.xonava_schema_version WHERE migration_id IN ('0002_workflow_signal_buffering', '0006_schema_version')`)
    await expect(assertPgFrameworkSchemaVersion(pool, { schema: VERSION_SCHEMA })).rejects.toThrow(new ConfigurationError(`PostgreSQL framework schema is missing reference migrations: 0002_workflow_signal_buffering, 0006_schema_version (not recorded in ${VERSION_SCHEMA}.xonava_schema_version)`))

    // Re-applying 0006 restores the rows and keeps the ones already recorded.
    const before = (await pool.query(`SELECT migration_id, applied_at FROM ${VERSION_SCHEMA}.xonava_schema_version WHERE migration_id = '0001_framework'`)).rows[0]
    await applyShipped(pool, VERSION_SCHEMA)
    await expect(assertPgFrameworkSchemaVersion(pool, { schema: VERSION_SCHEMA })).resolves.toBeUndefined()
    expect((await pool.query(`SELECT migration_id, applied_at FROM ${VERSION_SCHEMA}.xonava_schema_version WHERE migration_id = '0001_framework'`)).rows[0]).toEqual(before)
    expect((await pool.query(`SELECT count(*)::int AS n FROM ${VERSION_SCHEMA}.xonava_schema_version`)).rows[0].n).toBe(PG_FRAMEWORK_MIGRATIONS.length)
  })

  it("runs as an opt-in startup check", async () => {
    await expect(runFrameworkStartupChecks([createPgFrameworkSchemaCheck(pool, { schema: SCHEMA })])).resolves.toEqual(new Set(["framework-schema-version"]))
    await expect(runFrameworkStartupChecks([createPgFrameworkSchemaCheck(pool, { schema: "eq_framework_absent" })])).rejects.toThrow(new ConfigurationError(missingTable("eq_framework_absent")))
  })
})
