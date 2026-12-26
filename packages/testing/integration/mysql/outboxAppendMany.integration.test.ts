import mysql from "mysql2/promise"
import type { Pool, RowDataPacket } from "mysql2/promise"
import { afterAll, beforeAll, describe } from "vitest"
import { drizzle } from "drizzle-orm/mysql2"
import { createDrizzleMySqlOutboxSinkFactory, createDrizzleMySqlPersistenceProvider } from "@xonava/adapters/drizzle-mysql"
import { createMySqlFrameworkSchema } from "@xonava/adapters/drizzle-mysql/schema"
import { mysqlCertificationUrl } from "./database.js"
import { applyShippedMySqlMigrations, mysqlPoolFor } from "./frameworkMigrations.js"
import { mapNestedOutboxRecord } from "../shared/nestedDurableEffects.js"
import { defineOutboxAppendManyScenarios } from "../shared/outboxAppendMany.js"

const DATABASE = "framework_df_outbox_append_many"
const { outbox } = createMySqlFrameworkSchema()

describe("MySQL outbox appendMany", () => {
  let pool: Pool
  beforeAll(async () => {
    const admin = mysql.createPool({ uri: mysqlCertificationUrl(), connectionLimit: 2 })
    await admin.query(`DROP DATABASE IF EXISTS \`${DATABASE}\``)
    await admin.query(`CREATE DATABASE \`${DATABASE}\``)
    await admin.end()
    pool = mysqlPoolFor(DATABASE)
    await applyShippedMySqlMigrations(pool, ["events"])
  })
  afterAll(async () => { await pool.query(`DROP DATABASE IF EXISTS \`${DATABASE}\``); await pool.end() })
  defineOutboxAppendManyScenarios({
    label: "mysql",
    openSink: () => {
      let count = 0
      const db = drizzle(pool, { logger: { logQuery: () => { count += 1 } } })
      const persistence = createDrizzleMySqlPersistenceProvider({ db, registry: { get: () => undefined } as never })
      return { sink: createDrizzleMySqlOutboxSinkFactory(outbox, mapNestedOutboxRecord).create(persistence), statements: () => count }
    },
    reset: async () => { await pool.query("DELETE FROM outbox") },
    snapshot: async () => ((await pool.query<RowDataPacket[]>("SELECT id, idempotency_scope, idempotency_key, event_fingerprint, event_type, aggregate_id, CAST(payload AS CHAR) AS payload FROM outbox ORDER BY id"))[0] as object[]).map((row) => JSON.stringify(row)),
  })
})
