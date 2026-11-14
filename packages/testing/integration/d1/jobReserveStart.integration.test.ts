import { afterAll, beforeAll, describe } from "vitest"
import { defineReserveStartRaces } from "../shared/jobReserveStartRace.js"
import { openD1ReserveStartFixture } from "./reserveStartFixture.js"
import type { ReserveStartFixture } from "../shared/reserveStartFixture.js"

for (const history of ["best_effort", "required"] as const) {
  describe(`D1 job reserve/start under contention (${history})`, () => {
    let fixture: ReserveStartFixture
    beforeAll(async () => { fixture = await openD1ReserveStartFixture(history) })
    afterAll(async () => { await fixture?.close() })
    defineReserveStartRaces(`d1/${history}`, () => fixture)
  })
}
