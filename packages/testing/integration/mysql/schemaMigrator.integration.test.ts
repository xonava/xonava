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
import { applyShippedMySqlMigrations, mysqlMigrationStatements, mysqlPoolFor } from "./frameworkMigrations.js"
import { defineSchemaMigratorScenarios, type MigratorScenarioFixture } from "../shared/schemaMigrator.js"
import { readShippedMigrations } from "../shared/frameworkSchemaShape.js"

// One database per scenario: other suites use the same server concurrently.
let counter = 0
const admin = mysql.createPool({ uri: mysqlCertificationUrl(), connectionLimit: 2 })
afterAll(async () => { await admin.end() })

/** A pool whose connections fail on the first statement of one shipped file. */
function failingPool(pool: Pool, failing: string): MySqlMigrationPool {
  return {
    async getConnection(): Promise<MySqlMigrationConnection> {
      const connection: PoolConnection = await pool.getConnection()
      const file = (await readShippedMigrations("mysql")).find((entry) => entry.name === `${failing}.sql`)!
      const poisoned = new Set(mysqlMigrationStatements(file.sql))
      return {
        query: async (sql, values) => { if (poisoned.has(sql)) throw new Error(`injected failure in ${failing}`); return connection.query(sql, values) },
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
  const shipped = MYSQL_FRAMEWORK_MIGRATIONS
  const scalar = async (sql: string): Promise<unknown> => { const [rows] = await pool.query(sql); return Object.values((rows as Record<string, unknown>[])[0] ?? {})[0] }
  const versionTable = async (): Promise<boolean> => (await scalar(`SELECT COUNT(*) FROM information_schema.TABLES WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'xonava_schema_version'`)) === 1
  return {
    migrator: createMySqlSchemaMigrator({ pool: pool as unknown as MySqlMigrationPool }), shipped, versionMigration: "0007_schema_version",
    applyByHand: (count) => applyShippedMySqlMigrations(pool, count),
    recordFuture: async (id) => { await pool.query("INSERT INTO xonava_schema_version (migration_id) VALUES (?)", [id]) },
    unrecord: async (id) => { await pool.query("DELETE FROM xonava_schema_version WHERE migration_id = ?", [id]) },
    holdLock: async () => {
      const connection = await other.getConnection()
      await connection.query(`SELECT GET_LOCK(${MYSQL_LOCK_NAME_SQL}, 0)`)
      return async () => { await connection.query(`SELECT RELEASE_LOCK(${MYSQL_LOCK_NAME_SQL})`); connection.release() }
    },
    failingAt: (id) => createMySqlSchemaMigrator({ pool: failingPool(pool, id) }),
    recordedCount: async () => ((await versionTable()) ? Number(await scalar("SELECT COUNT(*) FROM xonava_schema_version")) : null),
    hasFrameworkTables: async () => (await scalar(`SELECT COUNT(*) FROM information_schema.TABLES WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'records'`)) === 1,
    another: () => createMySqlSchemaMigrator({ pool: other as unknown as MySqlMigrationPool }),
    dispose: async () => { await pool.end(); await other.end(); await admin.query(`DROP DATABASE IF EXISTS \`${database}\``) },
  }
}

describe("MySQL schema migrator", () => {
  defineSchemaMigratorScenarios("mysql", open, { rerunnable: false })

  it("takes the named lock per database: an apply in another database is not blocked", async () => {
    const first = await open()
    const second = await open()
    try {
      const release = await first.holdLock()
      expect(await second.migrator.apply()).toMatchObject({ applied: true })
      expect(await first.migrator.apply()).toMatchObject({ applied: false, reason: "SCHEMA_LOCKED" })
      await release()
    } finally { await first.dispose(); await second.dispose() }
  })

  it("stops at a real SQL failure and names the migration (a column the file adds already exists)", async () => {
    const f = await open()
    try {
      const failing = "0008_schedule_failure_count"
      await f.applyByHand(MYSQL_FRAMEWORK_MIGRATIONS.indexOf(failing))
      const database = `mig_my_${process.pid}_${counter}`
      const sabotage = mysqlPoolFor(database)
      await sabotage.query("ALTER TABLE schedules ADD COLUMN failure_count INT NOT NULL DEFAULT 0")
      const result = await f.migrator.apply()
      expect(result).toMatchObject({ applied: false, reason: "MIGRATION_FAILED", failed: { id: failing }, migrations: [] })
      expect(result.failed!.message).toMatch(/failure_count/i)
      await sabotage.query("ALTER TABLE schedules DROP COLUMN failure_count")
      await sabotage.end()
      expect(await f.migrator.apply()).toMatchObject({ applied: true, migrations: MYSQL_FRAMEWORK_MIGRATIONS.slice(MYSQL_FRAMEWORK_MIGRATIONS.indexOf(failing)) })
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
