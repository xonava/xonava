import type { RowDataPacket } from "mysql2/promise"
import { uniqueMySqlDatabase } from "../integration/mysql/database.js"
import { openMySqlReserveStartFixture } from "../integration/mysql/reserveStartFixture.js"
import { defineGracefulShutdownSuite } from "./gracefulShutdownSuite.js"

const database = uniqueMySqlDatabase("shutdown")
const fixture = openMySqlReserveStartFixture("required", database)

defineGracefulShutdownSuite({
  dialect: "mysql",
  database,
  fixture: () => fixture,
  createSchema: async () => {
    await fixture.createDatabase()
    await fixture.pool.query("CREATE TABLE completions(job_id VARCHAR(100) NOT NULL, worker_id VARCHAR(100) NOT NULL) ENGINE=InnoDB")
  },
  dropSchema: async () => { await fixture.dropDatabase(); await fixture.close() },
  reset: async () => { await fixture.reset(); await fixture.pool.query("DELETE FROM completions") },
  completions: async () => (await fixture.pool.query<RowDataPacket[]>("SELECT job_id AS jobId, worker_id AS workerId FROM completions"))[0] as { jobId: string; workerId: string }[],
})
