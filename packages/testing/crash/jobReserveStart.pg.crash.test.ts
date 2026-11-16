import { afterAll, beforeAll, describe } from "vitest"
import { openPgReserveStartFixture } from "../integration/pg/reserveStartFixture.js"
import { defineJobReserveStartCrashTests, type JobCrashDriver } from "./jobReserveStartSuite.js"

describe("PostgreSQL job reserve/start process crash", () => {
  const fixture = openPgReserveStartFixture("required")
  const driver: JobCrashDriver = { label: "postgres", dialect: "pg", fixture: () => fixture, whileDetached: (work) => work() }
  beforeAll(async () => { await fixture.createSchema() })
  afterAll(async () => { await fixture.dropSchema(); await fixture.close() })
  defineJobReserveStartCrashTests(() => driver)
})
