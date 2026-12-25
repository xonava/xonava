import mysql from "mysql2/promise"
import { drizzle } from "drizzle-orm/mysql2"
import { createAdminRunner, defineOperationsConfig } from "@xonava/core/admin"
import { createOperationContext } from "@xonava/core/operation"
import { DrizzleMySqlEntityRegistry, createDrizzleMySqlAuditSinkFactory, createDrizzleMySqlPersistenceProvider } from "@xonava/adapters/drizzle-mysql"
import { createMySqlFrameworkSchema } from "@xonava/adapters/drizzle-mysql/schema"
import { allowAll, requestFor } from "../../../core/src/admin/__tests__/adminFixtures.js"
import type { Pool, PoolConnection } from "mysql2/promise"
import { afterAll, describe, expect, it } from "vitest"
import { MYSQL_FRAMEWORK_MIGRATIONS } from "@xonava/adapters/drizzle-mysql/schema"
import { createMySqlSchemaMigrator, MYSQL_LOCK_NAME_SQL, type MySqlMigrationConnection, type MySqlMigrationPool } from "@xonava/adapters/migrate"
import { mysqlCertificationUrl } from "./database.js"
import { mysqlMigrationStatements, mysqlPoolFor } from "./frameworkMigrations.js"
import { defineSchemaMigratorScenarios, type MigratorScenarioFixture } from "../shared/schemaMigrator.js"
import { readMySqlCatalog } from "../shared/schemaCatalog.js"
import { readShippedMigrations } from "../shared/frameworkSchemaShape.js"

// One database per scenario: other suites use the same server concurrently.
let counter = 0
const admin = mysql.createPool({ uri: mysqlCertificationUrl(), connectionLimit: 2 })
afterAll(async () => { await admin.end() })

/** A pool whose connections fail on the statement of one shipped file that contains `fragment` (default: its first statement). */
function failingPool(pool: Pool, failing: string, fragment: string): MySqlMigrationPool {
  return {
    async getConnection(): Promise<MySqlMigrationConnection> {
      const connection: PoolConnection = await pool.getConnection()
      const file = (await readShippedMigrations("mysql")).find((entry) => entry.name === failing)!
      const poisoned = mysqlMigrationStatements(file.sql).find((statement) => statement.includes(fragment))
      return {
        query: async (sql, values) => { if (sql === poisoned) throw new Error(`injected failure in ${failing}`); return connection.query(sql, values) },
        release: () => connection.release(),
      }
    },
  }
}

async function open(): Promise<MigratorScenarioFixture> {
  const database = `mig_my_${process.pid}_${++counter}`
  await admin.query(`DROP DATABASE IF EXISTS \`${database}\``)
  await admin.query(`CREATE DATABASE \`${database}\``)
  const pool = mysqlPoolFor(database)
  const other = mysqlPoolFor(database)
  const over = (target: Pool): MigratorScenarioFixture["migrator"] => (domains) => createMySqlSchemaMigrator({ pool: target as unknown as MySqlMigrationPool, ...(domains === undefined ? {} : { domains }) })
  const rows = async (sql: string) => (await pool.query(sql))[0] as Record<string, unknown>[]
  return {
    dialect: "mysql", shipped: MYSQL_FRAMEWORK_MIGRATIONS, migrator: over(pool), another: over(other),
    run: async (sql) => { for (const statement of mysqlMigrationStatements(sql)) await pool.query(statement) },
    rows,
    record: async (id) => { await pool.query("INSERT INTO xonava_schema_version (migration_id) VALUES (?)", [id]) },
    catalog: () => readMySqlCatalog(rows),
    holdLock: async () => {
      const connection = await other.getConnection()
      await connection.query(`SELECT GET_LOCK(${MYSQL_LOCK_NAME_SQL}, 0)`)
      return async () => { await connection.query(`SELECT RELEASE_LOCK(${MYSQL_LOCK_NAME_SQL})`); connection.release() }
    },
    failingAt: (id, fragment = "") => createMySqlSchemaMigrator({ pool: failingPool(pool, id, fragment) }),
    dispose: async () => { await pool.end(); await other.end(); await admin.query(`DROP DATABASE IF EXISTS \`${database}\``) },
  }
}

describe("MySQL schema migrator", () => {
  defineSchemaMigratorScenarios(open)

  it("takes the named lock per database: an apply in another database is not blocked", async () => {
    const first = await open()
    const second = await open()
    try {
      const release = await first.holdLock()
      expect(await second.migrator().apply()).toMatchObject({ applied: true })
      expect(await first.migrator().apply()).toMatchObject({ applied: false, reason: "SCHEMA_LOCKED" })
      await release()
    } finally { await first.dispose(); await second.dispose() }
  })

  it("continues a run that died between two statements of a file, although the first table already exists", async () => {
    const f = await open()
    try {
      expect(await f.failingAt("jobs/0001_baseline", "EXISTS `jobs`").apply({ domains: ["jobs"] })).toMatchObject({ applied: false, failed: { id: "jobs/0001_baseline" } })
      expect((await f.rows("SELECT migration_id FROM xonava_schema_version WHERE migration_id LIKE 'jobs%'")).map((row) => row.migration_id)).toEqual(["jobs"])
      expect(await f.rows("SELECT TABLE_NAME AS name FROM information_schema.TABLES WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME LIKE 'job%'")).toHaveLength(2)
      expect(await f.migrator(["jobs"]).apply()).toMatchObject({ applied: true, migrations: ["jobs/0001_baseline"] })
      expect(await f.migrator(["jobs"]).status()).toMatchObject({ state: "current", columns: { ok: true } })
    } finally { await f.dispose() }
  })

  it("the first apply on an empty database succeeds and writes its audit record to the table that apply created", async () => {
    const database = `mig_my_audit_${process.pid}`
    await admin.query(`DROP DATABASE IF EXISTS \`${database}\``)
    await admin.query(`CREATE DATABASE \`${database}\``)
    const pool = mysqlPoolFor(database)
    try {
      const environment = createOperationContext({
        persistence: createDrizzleMySqlPersistenceProvider({ db: drizzle(pool) as never, registry: new DrizzleMySqlEntityRegistry() }) as never, runtimeCapabilities: { deferredExecution: false, cache: false },
        clock: { now: () => new Date() }, idGenerator: (() => { let n = 0; return () => `first-apply-${++n}` })(),
        auditSinkFactory: createDrizzleMySqlAuditSinkFactory(createMySqlFrameworkSchema().audit) as never,
      } as never)
      const config = defineOperationsConfig({ environment, operator: (request) => requestFor(request, undefined, "2020-01-01T00:00:00.000Z"), authorize: allowAll, schema: createMySqlSchemaMigrator({ pool: pool as unknown as MySqlMigrationPool }) })
      expect(await createAdminRunner(config).run({ action: "schema.apply", confirm: true })).toMatchObject({ applied: true, remaining: [] })
      const [rows] = await pool.query("SELECT action, resource_type FROM audit")
      expect(rows).toEqual([{ action: "admin.schema.apply", resource_type: "framework-schema" }])
    } finally { await pool.end(); await admin.query(`DROP DATABASE IF EXISTS \`${database}\``) }
  })
})
