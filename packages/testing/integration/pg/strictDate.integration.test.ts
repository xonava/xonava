import pg from "pg"
import { afterAll, beforeAll } from "vitest"
import { defineStrictDateSuite, STRICT_DATE_TZ } from "../shared/strictDate.js"
import { pgCertificationUrl } from "./database.js"

// node-postgres serializes a Date in the process's local zone; set it before any query runs.
process.env.TZ = STRICT_DATE_TZ

const TABLE = "strict_date_it_pg"
const pool = new pg.Pool({ connectionString: pgCertificationUrl(), max: 2 })

beforeAll(async () => { await pool.query(`DROP TABLE IF EXISTS ${TABLE}; CREATE TABLE ${TABLE}(id serial primary key, due_on date)`) })
afterAll(async () => { await pool.query(`DROP TABLE IF EXISTS ${TABLE}`); await pool.end() })

defineStrictDateSuite("PostgreSQL", () => ({
  async store(value) {
    const result = await pool.query(`INSERT INTO ${TABLE}(due_on) VALUES($1) RETURNING to_char(due_on, 'YYYY-MM-DD') AS d`, [value])
    return (result.rows[0] as { d: string }).d
  },
  async count() { return Number((await pool.query(`SELECT count(*) AS n FROM ${TABLE}`)).rows[0].n) },
}), { dateShiftsInLocalZone: true })
