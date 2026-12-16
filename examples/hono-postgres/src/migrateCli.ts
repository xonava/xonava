import pg from "pg"
import { migrate } from "./migrate.js"

const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL })
try {
  await migrate(pool)
  console.log("migrations applied")
} finally {
  await pool.end()
}
