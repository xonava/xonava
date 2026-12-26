import mysql from "mysql2/promise"
import { afterAll, beforeAll, describe } from "vitest"
import { DrizzleMySqlQuotaStore, mysqlQuotaSchemaSql } from "@xonava/adapters/drizzle-mysql"
import { mysqlCertificationUrl } from "../integration/mysql/database.js"
import { defineQuotaCrashTests } from "./quotaSuite.js"

describe("MySQL quota process crash", () => {
  const pool = mysql.createPool({ uri: mysqlCertificationUrl(), connectionLimit: 2 })
  beforeAll(async () => { for (const statement of mysqlQuotaSchemaSql()) await pool.query(statement) })
  afterAll(() => pool.end())
  defineQuotaCrashTests({ dialect: "mysql", target: mysqlCertificationUrl, withStore: (work) => work(new DrizzleMySqlQuotaStore(pool)) })
})
