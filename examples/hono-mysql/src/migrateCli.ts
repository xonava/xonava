import { existsSync } from "node:fs"
import mysql from "mysql2/promise"
import { migrate } from "./migrate.js"

// Reads .env when there is one (copy .env.example to .env); a variable already set in the shell wins.
if (existsSync(".env")) process.loadEnvFile(".env")

const pool = mysql.createPool(process.env.DATABASE_URL ?? "")
try {
  await migrate(pool)
  console.log("migrations applied")
} finally {
  await pool.end()
}
