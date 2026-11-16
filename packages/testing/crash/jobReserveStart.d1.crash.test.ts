import { afterAll, beforeAll, describe } from "vitest"
import { temporaryD1Fixture } from "../integration/d1/database.js"
import { openD1ReserveStartFixture } from "../integration/d1/reserveStartFixture.js"
import type { ReserveStartFixture } from "../integration/shared/reserveStartFixture.js"
import { defineJobReserveStartCrashTests, type JobCrashDriver } from "./jobReserveStartSuite.js"

describe("D1 job reserve/start process crash", () => {
  let fixture: ReserveStartFixture
  let persistPath = ""
  let cleanup: () => Promise<void> = async () => undefined
  const driver: JobCrashDriver = {
    label: "d1", dialect: "d1", fixture: () => fixture,
    get persistPath() { return persistPath },
    // The child owns the persisted database while it runs, exactly like the D1 crash suite: close around it, then reopen.
    whileDetached: async (work) => {
      await fixture.close()
      try { return await work() } finally { fixture = await openD1ReserveStartFixture("required", persistPath) }
    },
  }
  beforeAll(async () => {
    const temporary = await temporaryD1Fixture()
    persistPath = temporary.persistPath!
    cleanup = temporary.cleanup
    await temporary.close()
    fixture = await openD1ReserveStartFixture("required", persistPath)
  })
  afterAll(async () => { await fixture?.close(); await cleanup() })
  defineJobReserveStartCrashTests(() => driver)
})
