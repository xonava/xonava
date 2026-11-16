import { afterAll, beforeAll } from "vitest"
import { defineStrictDateSuite, STRICT_DATE_TZ } from "../shared/strictDate.js"
import { temporaryD1Fixture } from "./database.js"

process.env.TZ = STRICT_DATE_TZ

let fixture: Awaited<ReturnType<typeof temporaryD1Fixture>>
beforeAll(async () => {
  fixture = await temporaryD1Fixture()
  await fixture.db.prepare("CREATE TABLE strict_date_it_d1(id INTEGER PRIMARY KEY AUTOINCREMENT, due_on TEXT)").run()
})
afterAll(async () => { await fixture.close(); await fixture.cleanup() })

// D1 columns are text: a strict YYYY-MM-DD string is stored verbatim. D1 cannot bind a Date, so the driver-shift case does not apply.
defineStrictDateSuite("D1", () => ({
  async store(value) {
    const result = await fixture.db.prepare("INSERT INTO strict_date_it_d1(due_on) VALUES(?)").bind(value).run()
    const row = await fixture.db.prepare("SELECT due_on FROM strict_date_it_d1 WHERE id = ?").bind(result.meta.last_row_id).first<{ due_on: string }>()
    return row!.due_on
  },
  async count() { return (await fixture.db.prepare("SELECT count(*) AS n FROM strict_date_it_d1").first<{ n: number }>())!.n },
}), { dateShiftsInLocalZone: false })
