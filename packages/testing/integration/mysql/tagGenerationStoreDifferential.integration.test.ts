import mysql from "mysql2/promise"
import type { Pool, RowDataPacket } from "mysql2/promise"
import { afterAll, beforeAll, describe } from "vitest"
import { createMySqlTagGenerationStore } from "@xonava/adapters/drizzle-mysql"
import { applyShippedMySqlMigrations } from "../../fixtures/mysql/bootstrap.js"
import { mysqlCertificationUrl, uniqueMySqlDatabase } from "./database.js"
import {
  defineConcurrentInvalidation, defineKvConcurrentInvalidation, defineKvGenerationDifferential, defineTagGenerationDifferential, defineTagGenerationRegressions,
  type TagGenerationStoreDifferentialDriver,
} from "../shared/tagGenerationStoreDifferential.js"

const DATABASE = uniqueMySqlDatabase("tag_generation")

function databaseUrl(): string {
  const url = new URL(mysqlCertificationUrl())
  url.pathname = `/${DATABASE}`
  return url.toString()
}

describe("MySQL tag generation store differential", () => {
  // The pool connects lazily; the database is created in beforeAll before the first query.
  const pool: Pool = mysql.createPool({ uri: databaseUrl(), connectionLimit: 12 })
  const driver: TagGenerationStoreDifferentialDriver = {
    label: "mysql",
    store: createMySqlTagGenerationStore(pool),
    maxWorkers: 10,
    // First advances of one tag waiting behind each other may deadlock (ER_LOCK_DEADLOCK 1213); InnoDB aborts one victim, which changed nothing.
    retryable: (error) => ((error as { cause?: { errno?: number } }).cause?.errno ?? (error as { errno?: number }).errno) === 1213,
    reset: async () => { await pool.query("DELETE FROM cache_generations") },
    dump: async () => ((await pool.query<RowDataPacket[]>("SELECT `scope`, generation FROM cache_generations"))[0] as Record<string, unknown>[]).map((r) => ({ tag: r.scope as string, generation: Number(r.generation) })),
    seed: async (tag, generation) => { await pool.query("INSERT INTO cache_generations(`scope`,generation) VALUES(?,?)", [tag, generation]) },
  }

  beforeAll(async () => {
    const admin = mysql.createPool({ uri: mysqlCertificationUrl(), connectionLimit: 2 })
    await admin.query(`DROP DATABASE IF EXISTS \`${DATABASE}\``)
    await admin.query(`CREATE DATABASE \`${DATABASE}\``)
    await admin.end()
    await applyShippedMySqlMigrations(pool, ["cache"])
  })
  afterAll(async () => {
    await pool.end()
    const admin = mysql.createPool({ uri: mysqlCertificationUrl(), connectionLimit: 2 })
    await admin.query(`DROP DATABASE IF EXISTS \`${DATABASE}\``)
    await admin.end()
  })

  defineTagGenerationRegressions(driver)
  defineTagGenerationDifferential(driver)
  defineConcurrentInvalidation(driver)
  defineKvGenerationDifferential("mysql")
  defineKvConcurrentInvalidation("mysql")
})
