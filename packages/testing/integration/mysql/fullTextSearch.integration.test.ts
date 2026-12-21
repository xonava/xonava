import { afterAll, beforeAll } from "vitest"
import mysql from "mysql2/promise"
import { drizzle } from "drizzle-orm/mysql2"
import { mysqlTable, varchar } from "drizzle-orm/mysql-core"
import { createMySqlFullTextSearchPort, mySqlFullTextIndexSql } from "@xonava/adapters/drizzle-mysql"
import { defineFullTextSearchSuite, FULL_TEXT_ROWS } from "../shared/fullTextSearch.js"
import { mysqlCertificationUrl } from "./database.js"

const docs = mysqlTable("ft_docs", { id: varchar("id", { length: 100 }).primaryKey(), tenantId: varchar("tenant_id", { length: 100 }).notNull(), title: varchar("title", { length: 200 }).notNull(), body: varchar("body", { length: 400 }).notNull() })
const entity = { definition: { name: "doc" }, table: docs, columnMap: { id: docs.id, tenantId: docs.tenantId, title: docs.title, body: docs.body } }
const pool = mysql.createPool({ uri: mysqlCertificationUrl(), connectionLimit: 4 })
const db = drizzle(pool)

beforeAll(async () => {
  await pool.query("DROP TABLE IF EXISTS ft_docs")
  await pool.query("CREATE TABLE ft_docs (id VARCHAR(100) PRIMARY KEY, tenant_id VARCHAR(100) NOT NULL, title VARCHAR(200) NOT NULL, body VARCHAR(400) NOT NULL) ENGINE=InnoDB")
  for (const row of FULL_TEXT_ROWS) await pool.query("INSERT INTO ft_docs VALUES (?,?,?,?)", [...row])
  for (const statement of mySqlFullTextIndexSql(entity, { fields: ["title", "body"] })) await pool.query(statement)
})
afterAll(async () => { await pool.query("DROP TABLE IF EXISTS ft_docs"); await pool.end() })

defineFullTextSearchSuite("MySQL", { port: (tenantField) => createMySqlFullTextSearchPort(db, entity, { portKey: "docs", fields: ["title", "body"], ...(tenantField ? { tenantField } : {}) }) })
