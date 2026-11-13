import { afterAll, beforeAll } from "vitest"
import mysql from "mysql2/promise"
import { drizzle } from "drizzle-orm/mysql2"
import { int, mysqlTable, text, varchar } from "drizzle-orm/mysql-core"
import { createDrizzleMySqlPersistenceProvider, defineDrizzleEntity, DrizzleMySqlEntityRegistry, type MySqlDatabaseLike } from "@xonava/adapters/drizzle-mysql"
import { DDE_ENTITY, ddeOptions, defineDrizzleEntityCrudSuite } from "../shared/defineDrizzleEntity.js"
import { mysqlCertificationUrl } from "./database.js"

// Private table name: other suites use the same database.
const TABLE = "dde_items"
const items = mysqlTable(TABLE, {
  id: varchar("id", { length: 100 }).primaryKey(),
  tenantId: varchar("tenant_id", { length: 100 }).notNull(),
  name: varchar("name", { length: 255 }).notNull(),
  note: text("note"),
  priority: int("priority").notNull().default(0),
  version: int("version").notNull(),
})

const registry = new DrizzleMySqlEntityRegistry()
const { definition } = defineDrizzleEntity(items, { ...ddeOptions, registry, entity: { name: DDE_ENTITY } })

const pool = mysql.createPool({ uri: mysqlCertificationUrl(), connectionLimit: 6 })
const provider = createDrizzleMySqlPersistenceProvider({ db: drizzle(pool) as unknown as MySqlDatabaseLike, registry })

beforeAll(async () => {
  await pool.query(`DROP TABLE IF EXISTS ${TABLE}`)
  await pool.query(`CREATE TABLE ${TABLE} (id VARCHAR(100) PRIMARY KEY, tenant_id VARCHAR(100) NOT NULL, name VARCHAR(255) NOT NULL, note TEXT, priority INT NOT NULL DEFAULT 0, version INT NOT NULL) ENGINE=InnoDB`)
})
afterAll(async () => {
  await pool.query(`DROP TABLE IF EXISTS ${TABLE}`)
  await pool.end()
})

defineDrizzleEntityCrudSuite("MySQL", { definition, provider: () => provider })
