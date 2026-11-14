import mysql from "mysql2/promise"
import { afterAll, beforeAll } from "vitest"
import { defineStrictDateSuite, STRICT_DATE_TZ } from "../shared/strictDate.js"
import { mysqlCertificationUrl } from "./database.js"

// mysql2 serializes a Date in the process's local zone by default; set it before any query runs.
process.env.TZ = STRICT_DATE_TZ

const TABLE = "strict_date_it_mysql"
const pool = mysql.createPool({ uri: mysqlCertificationUrl(), connectionLimit: 2, dateStrings: true })

beforeAll(async () => {
  await pool.query(`DROP TABLE IF EXISTS \`${TABLE}\``)
  await pool.query(`CREATE TABLE \`${TABLE}\`(id int auto_increment primary key, due_on date)`)
})
afterAll(async () => { await pool.query(`DROP TABLE IF EXISTS \`${TABLE}\``); await pool.end() })

defineStrictDateSuite("MySQL", () => ({
  async store(value) {
    const [result] = await pool.query(`INSERT INTO \`${TABLE}\`(due_on) VALUES(?)`, [value])
    const [rows] = await pool.query(`SELECT DATE_FORMAT(due_on, '%Y-%m-%d') AS d FROM \`${TABLE}\` WHERE id = ?`, [(result as { insertId: number }).insertId])
    return (rows as Array<{ d: string }>)[0]!.d
  },
  async count() {
    const [rows] = await pool.query(`SELECT count(*) AS n FROM \`${TABLE}\``)
    return Number((rows as Array<{ n: number }>)[0]!.n)
  },
}), { dateShiftsInLocalZone: true })
