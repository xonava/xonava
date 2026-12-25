import pg from "pg"
import { drizzle } from "drizzle-orm/node-postgres"
import { createAdminRunner, defineOperationsConfig } from "@xonava/core/admin"
import { createOperationContext } from "@xonava/core/operation"
import { createDrizzleAuditSinkFactory, createDrizzlePersistenceProvider } from "@xonava/adapters/drizzle-pg"
import { createPgFrameworkSchema } from "@xonava/adapters/drizzle-pg/schema"
import { allowAll, requestFor } from "../../../core/src/admin/__tests__/adminFixtures.js"
import { afterAll, describe, expect, it } from "vitest"
import { PG_FRAMEWORK_MIGRATIONS } from "@xonava/adapters/drizzle-pg/schema"
import { createPgSchemaMigrator, pgSchemaLockKey, type PgMigrationConnection, type PgMigrationPool } from "@xonava/adapters/migrate"
import { pgCertificationUrl } from "./database.js"
import { defineSchemaMigratorScenarios, type MigratorScenarioFixture } from "../shared/schemaMigrator.js"
import { readPgCatalog } from "../shared/schemaCatalog.js"
import { readShippedMigrations } from "../shared/frameworkSchemaShape.js"

// One schema per scenario: other suites use the same server concurrently.
let counter = 0
const pool = new pg.Pool({ connectionString: pgCertificationUrl(), max: 8 })
afterAll(async () => { await pool.end() })

/** A pool whose connections fail on the statement of one shipped file, as a database error would. */
function failingPool(schema: string, failing: string): PgMigrationPool {
  return {
    async connect(): Promise<PgMigrationConnection> {
      const connection = await pool.connect()
      const poisoned = (await readShippedMigrations("postgres")).find((file) => file.name === failing)!.sql.replaceAll("framework_test", schema)
      return {
        query: async (text, values) => { if (text === poisoned) throw new Error(`injected failure in ${failing}`); return connection.query(text, values) },
        release: (error) => connection.release(error),
      }
    },
  }
}

async function open(): Promise<MigratorScenarioFixture> {
  const schema = `mig_pg_${process.pid}_${++counter}`
  await pool.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`)
  const query = async (sql: string) => (await pool.query(sql.replaceAll("framework_test", schema))).rows as Record<string, unknown>[]
  const migrator: MigratorScenarioFixture["migrator"] = (domains) => createPgSchemaMigrator({ pool, schema, ...(domains === undefined ? {} : { domains }) })
  const lockQuery = (fn: "pg_advisory_lock" | "pg_advisory_unlock", client: pg.PoolClient) => client.query(`SELECT ${fn}(hashtextextended($1::text, 0))`, [pgSchemaLockKey(schema)])
  return {
    dialect: "postgres", shipped: PG_FRAMEWORK_MIGRATIONS, migrator, another: migrator,
    run: async (sql) => { await query(sql) },
    rows: query,
    record: async (id) => { await pool.query(`INSERT INTO ${schema}.xonava_schema_version (migration_id) VALUES ($1)`, [id]) },
    catalog: () => readPgCatalog(async (sql) => (await pool.query(sql)).rows, schema),
    holdLock: async () => {
      const client = await pool.connect()
      await lockQuery("pg_advisory_lock", client)
      return async () => { await lockQuery("pg_advisory_unlock", client); client.release() }
    },
    failingAt: (id) => createPgSchemaMigrator({ pool: failingPool(schema, id), schema }),
    dispose: async () => { await pool.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`) },
  }
}

describe("PostgreSQL schema migrator", () => {
  defineSchemaMigratorScenarios(open)

  it("the first apply on an empty schema succeeds and writes its audit record to the table that apply created", async () => {
    const schema = `mig_pg_audit_${process.pid}`
    await pool.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`)
    try {
      const { auditRecords } = createPgFrameworkSchema({ schema })
      const environment = createOperationContext({
        persistence: createDrizzlePersistenceProvider({ db: drizzle(pool) as never, registry: { get: () => undefined } as never }) as never, runtimeCapabilities: { deferredExecution: false, cache: false },
        clock: { now: () => new Date() }, idGenerator: (() => { let n = 0; return () => `first-apply-${++n}` })(),
        auditSinkFactory: createDrizzleAuditSinkFactory(auditRecords) as never,
      } as never)
      const config = defineOperationsConfig({ environment, operator: (request) => requestFor(request, undefined, "2020-01-01T00:00:00.000Z"), authorize: allowAll, schema: createPgSchemaMigrator({ pool, schema }) })
      const result = await createAdminRunner(config).run({ action: "schema.apply", confirm: true })
      expect(result).toMatchObject({ applied: true, remaining: [] })
      const rows = await pool.query(`SELECT action, resource_type FROM ${schema}.audit_records`)
      expect(rows.rows).toEqual([{ action: "admin.schema.apply", resource_type: "framework-schema" }])
    } finally { await pool.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`) }
  })
})
