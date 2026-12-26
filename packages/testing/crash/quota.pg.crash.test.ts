import pg from "pg"
import { afterAll, beforeAll, describe } from "vitest"
import { DrizzlePgQuotaStore } from "@xonava/adapters/drizzle-pg"
import { openPgFixture, pgCertificationUrl } from "../integration/pg/database.js"
import { defineQuotaCrashTests } from "./quotaSuite.js"

describe("PostgreSQL quota process crash", () => {
  const pool = new pg.Pool({ connectionString: pgCertificationUrl(), max: 2 })
  beforeAll(async () => { const fixture = await openPgFixture(); await fixture.end() })
  afterAll(() => pool.end())
  defineQuotaCrashTests({ dialect: "pg", target: pgCertificationUrl, withStore: (work) => work(new DrizzlePgQuotaStore(pool, "framework_test")) })
})
