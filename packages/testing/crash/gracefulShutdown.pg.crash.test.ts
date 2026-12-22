import { openPgReserveStartFixture, RESERVE_START_PG_SCHEMA } from "../integration/pg/reserveStartFixture.js"
import { defineGracefulShutdownSuite } from "./gracefulShutdownSuite.js"

const fixture = openPgReserveStartFixture("required")

defineGracefulShutdownSuite({
  dialect: "pg",
  database: "-",
  fixture: () => fixture,
  createSchema: async () => {
    await fixture.createSchema()
    await fixture.pool.query(`CREATE TABLE ${RESERVE_START_PG_SCHEMA}.completions(job_id text not null, worker_id text not null)`)
  },
  dropSchema: async () => { await fixture.dropSchema(); await fixture.close() },
  reset: async () => { await fixture.reset(); await fixture.pool.query(`TRUNCATE ${RESERVE_START_PG_SCHEMA}.completions`) },
  completions: async () => (await fixture.pool.query(`SELECT job_id AS "jobId", worker_id AS "workerId" FROM ${RESERVE_START_PG_SCHEMA}.completions`)).rows,
})
