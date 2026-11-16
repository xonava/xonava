import { afterAll, beforeAll, describe } from "vitest"
import { openMySqlReserveStartFixture } from "../integration/mysql/reserveStartFixture.js"
import { defineJobReserveStartCrashTests, type JobCrashDriver } from "./jobReserveStartSuite.js"

describe("MySQL job reserve/start process crash", () => {
  const fixture = openMySqlReserveStartFixture("required")
  const driver: JobCrashDriver = { label: "mysql", dialect: "mysql", fixture: () => fixture, whileDetached: (work) => work() }
  beforeAll(async () => { await fixture.createDatabase() })
  afterAll(async () => { await fixture.close(); await fixture.dropDatabase() })
  defineJobReserveStartCrashTests(() => driver)
})
