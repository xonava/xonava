import { int, mysqlTable, varchar } from "drizzle-orm/mysql-core"
import { afterAll, beforeAll } from "vitest"
import mysql from "mysql2/promise"
import { drizzle } from "drizzle-orm/mysql2"
import { createDrizzleMySqlPersistenceProvider, DrizzleMySqlEntityRegistry, type MySqlDatabaseLike } from "@xonava/adapters/drizzle-mysql"
import type { RepositoryReadSource } from "@xonava/core/persistence"
import { defineCrudHttpReadConsistencySuite, rcDescriptor } from "../shared/crudHttpReadConsistency.js"
import { mysqlCertificationUrl } from "./database.js"

const widgets = mysqlTable("rch_widgets", { id: varchar("id", { length: 100 }).primaryKey(), tenantId: varchar("tenant_id", { length: 100 }).notNull(), name: varchar("name", { length: 255 }).notNull(), version: int("version").notNull() })
const pool = mysql.createPool({ uri: mysqlCertificationUrl(), connectionLimit: 6 })
const db = drizzle(pool) as unknown as MySqlDatabaseLike
const registry = new DrizzleMySqlEntityRegistry().register(rcDescriptor as never, widgets, { id: widgets.id, tenantId: widgets.tenantId, name: widgets.name, version: widgets.version } as never)
beforeAll(async () => {
  await pool.query("DROP TABLE IF EXISTS rch_widgets")
  await pool.query("CREATE TABLE rch_widgets (id VARCHAR(100) PRIMARY KEY, tenant_id VARCHAR(100) NOT NULL, name VARCHAR(255) NOT NULL, version INT NOT NULL) ENGINE=InnoDB")
})
afterAll(async () => { await pool.query("DROP TABLE IF EXISTS rch_widgets"); await pool.end() })

defineCrudHttpReadConsistencySuite("MySQL", {
  provider: (readSource?: RepositoryReadSource) => createDrizzleMySqlPersistenceProvider({ db, registry, ...(readSource ? { readSource } : {}) }),
  replicas: true,
})
