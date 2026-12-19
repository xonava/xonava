import { int, mysqlTable, varchar } from "drizzle-orm/mysql-core"
import { afterAll, beforeAll } from "vitest"
import mysql from "mysql2/promise"
import { drizzle } from "drizzle-orm/mysql2"
import { createDrizzleMySqlPersistenceProvider, DrizzleMySqlEntityRegistry, type MySqlDatabaseLike } from "@xonava/adapters/drizzle-mysql"
import { defineListTotalsSuite, listTotalsDescriptor } from "../shared/listTotals.js"
import { mysqlCertificationUrl } from "./database.js"

const items = mysqlTable("lt_items", { id: varchar("id", { length: 100 }).primaryKey(), grp: varchar("grp", { length: 100 }).notNull(), rank: int("rank").notNull() })

const pool = mysql.createPool({ uri: mysqlCertificationUrl(), connectionLimit: 6 })
const statements: string[] = []
const registry = new DrizzleMySqlEntityRegistry().register(listTotalsDescriptor, items, { id: items.id, grp: items.grp, rank: items.rank })
const provider = createDrizzleMySqlPersistenceProvider({ db: drizzle(pool, { logger: { logQuery: (sql) => { statements.push(sql) } } }) as unknown as MySqlDatabaseLike, registry })

beforeAll(async () => {
  await pool.query("DROP TABLE IF EXISTS lt_items")
  await pool.query("CREATE TABLE lt_items (id VARCHAR(100) PRIMARY KEY, grp VARCHAR(100) NOT NULL, `rank` INT NOT NULL) ENGINE=InnoDB")
})
afterAll(async () => { await pool.query("DROP TABLE IF EXISTS lt_items"); await pool.end() })

defineListTotalsSuite("MySQL", { provider: () => provider, statements: () => statements, reset: () => { statements.length = 0 } })
