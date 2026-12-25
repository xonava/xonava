import { drizzle } from "drizzle-orm/node-postgres"
import pg from "pg"
import { afterAll, beforeAll, describe } from "vitest"
import { createDbTagGenerationStore } from "@xonava/adapters/cache"
import { createPgFrameworkSchema } from "@xonava/adapters/drizzle-pg/schema"
import { applyShippedPgMigrations } from "./frameworkMigrations.js"
import { pgCertificationUrl } from "./database.js"
import {
  defineConcurrentInvalidation, defineKvConcurrentInvalidation, defineKvGenerationDifferential, defineTagGenerationDifferential, defineTagGenerationRegressions,
  type TagGenerationStoreDifferentialDriver,
} from "../shared/tagGenerationStoreDifferential.js"

const SCHEMA = "df_tag_generation"
// The table is the shipped one: the reference migrations applied to a schema of their own, mapped with the adapter's Drizzle schema.
const { tagGenerations: generations } = createPgFrameworkSchema({ schema: SCHEMA })

describe("PostgreSQL tag generation store differential", () => {
  const pool = new pg.Pool({ connectionString: pgCertificationUrl(), max: 12 })
  const driver: TagGenerationStoreDifferentialDriver = {
    label: "postgres",
    store: createDbTagGenerationStore({ db: drizzle(pool) as never, table: generations }),
    maxWorkers: 10,
    reset: async () => { await pool.query(`TRUNCATE ${SCHEMA}.tag_generations`) },
    dump: async () => (await pool.query(`SELECT tag, generation FROM ${SCHEMA}.tag_generations`)).rows.map((r) => ({ tag: r.tag as string, generation: Number(r.generation) })),
    seed: async (tag, generation) => { await pool.query(`INSERT INTO ${SCHEMA}.tag_generations(tag,generation) VALUES($1,$2)`, [tag, generation]) },
  }

  beforeAll(async () => {
    await pool.query(`DROP SCHEMA IF EXISTS ${SCHEMA} CASCADE`); await applyShippedPgMigrations(pool, SCHEMA, ["cache"])
  })
  afterAll(async () => { await pool.query(`DROP SCHEMA IF EXISTS ${SCHEMA} CASCADE`); await pool.end() })

  defineTagGenerationRegressions(driver)
  defineTagGenerationDifferential(driver)
  defineConcurrentInvalidation(driver)
  defineKvGenerationDifferential("postgres")
  defineKvConcurrentInvalidation("postgres")
})
