import mysql from "mysql2/promise"
import { migrate } from "./migrate.js"

const pool = mysql.createPool(process.env.DATABASE_URL ?? "")
try {
  await migrate(pool)
  console.log("migrations applied")
} finally {
  await pool.end()
}
