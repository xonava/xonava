import { datetime, int, mysqlTable, varchar } from "drizzle-orm/mysql-core"
import { afterAll, beforeAll } from "vitest"
import mysql from "mysql2/promise"
import { drizzle } from "drizzle-orm/mysql2"
import { createDrizzleMySqlPersistenceProvider, DrizzleMySqlEntityRegistry, type MySqlDatabaseLike } from "@xonava/adapters/drizzle-mysql"
import { defineWriteResponseParitySuite, writeParityDescriptor } from "../shared/writeResponseParity.js"
import { mysqlCertificationUrl } from "./database.js"

const items = mysqlTable("wrp_items", {
  id: varchar("id", { length: 100 }).primaryKey(), tenantId: varchar("tenant_id", { length: 100 }).notNull(), ownerId: varchar("owner_id", { length: 100 }).notNull(), name: varchar("name", { length: 100 }).notNull(),
  secret: varchar("secret", { length: 100 }).notNull(), status: varchar("status", { length: 100 }).notNull(), createdAt: datetime("created_at", { fsp: 3, mode: "date" }).notNull(), upperName: varchar("upper_name", { length: 100 }), version: int("version").notNull(),
})
const pool = mysql.createPool({ uri: mysqlCertificationUrl(), connectionLimit: 4 })
const registry = new DrizzleMySqlEntityRegistry().register(writeParityDescriptor, items, { id: items.id, tenantId: items.tenantId, ownerId: items.ownerId, name: items.name, secret: items.secret, status: items.status, createdAt: items.createdAt, upperName: items.upperName, version: items.version })
const provider = createDrizzleMySqlPersistenceProvider({ db: drizzle(pool) as unknown as MySqlDatabaseLike, registry })

beforeAll(async () => {
  await pool.query("DROP TABLE IF EXISTS wrp_items")
  await pool.query("CREATE TABLE wrp_items (id VARCHAR(100) PRIMARY KEY, tenant_id VARCHAR(100) NOT NULL, owner_id VARCHAR(100) NOT NULL, name VARCHAR(100) NOT NULL, secret VARCHAR(100) NOT NULL, status VARCHAR(100) NOT NULL DEFAULT 'new', created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3), upper_name VARCHAR(100) GENERATED ALWAYS AS (UPPER(name)) STORED, version INT NOT NULL DEFAULT 1) ENGINE=InnoDB")
})
afterAll(async () => { await pool.query("DROP TABLE IF EXISTS wrp_items"); await pool.end() })

defineWriteResponseParitySuite("MySQL", { provider: () => provider })
