import { afterAll, beforeAll, describe } from "vitest"
import { defineReserveStartRaces } from "../shared/jobReserveStartRace.js"
import { openMySqlReserveStartFixture } from "./reserveStartFixture.js"

for (const history of ["required", "best_effort"] as const) {
  describe(`MySQL job reserve/start under contention (${history})`, () => {
    const fixture = openMySqlReserveStartFixture(history)
    beforeAll(async () => { await fixture.createDatabase() })
    afterAll(async () => { await fixture.close(); await fixture.dropDatabase() })
    defineReserveStartRaces(`mysql/${history}`, () => fixture)
  })
}
