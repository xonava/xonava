import { afterAll, beforeAll, describe } from "vitest"
import { defineReserveStartRaces } from "../shared/jobReserveStartRace.js"
import { openPgReserveStartFixture } from "./reserveStartFixture.js"

for (const history of ["best_effort", "required"] as const) {
  describe(`PostgreSQL job reserve/start under contention (${history})`, () => {
    const fixture = openPgReserveStartFixture(history)
    beforeAll(async () => { await fixture.createSchema() })
    afterAll(async () => { await fixture.dropSchema(); await fixture.close() })
    defineReserveStartRaces(`postgres/${history}`, () => fixture)
  })
}
