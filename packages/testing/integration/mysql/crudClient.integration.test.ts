import { bigint, boolean, mysqlTable, varchar } from "drizzle-orm/mysql-core"
import { afterAll, beforeAll } from "vitest"
import mysql from "mysql2/promise"
import { drizzle } from "drizzle-orm/mysql2"
import { createDrizzleMySqlIdempotencyStore, createDrizzleMySqlPersistenceProvider, DrizzleMySqlEntityRegistry, type MySqlDatabaseLike } from "@xonava/adapters/drizzle-mysql"
import { defineCrudClientSuite } from "../shared/crudClientSuite.js"
import { defineCustomEndpointsSuite } from "../shared/customEndpoints.js"
import { widgetDescriptor } from "../shared/crudOpenApi.js"
import { crudIdempotencyDdl, crudIdempotencyTable } from "./crudIdempotencyTable.js"
import { mysqlCertificationUrl } from "./database.js"

const widgets = mysqlTable("cc_widgets", { id: varchar("id", { length: 100 }).primaryKey(), tenantId: varchar("tenant_id", { length: 100 }).notNull(), name: varchar("name", { length: 255 }).notNull(), status: varchar("status", { length: 50 }).notNull(), quantity: bigint("quantity", { mode: "number" }).notNull(), active: boolean("active").notNull(), note: varchar("note", { length: 255 }), version: bigint("version", { mode: "number" }).notNull() })

const idempotency = crudIdempotencyTable("cc_idempotency")

const pool = mysql.createPool({ uri: mysqlCertificationUrl(), connectionLimit: 6 })
const registry = new DrizzleMySqlEntityRegistry().register(widgetDescriptor, widgets, { id: widgets.id, tenantId: widgets.tenantId, name: widgets.name, status: widgets.status, quantity: widgets.quantity, active: widgets.active, note: widgets.note, version: widgets.version })
const provider = createDrizzleMySqlPersistenceProvider({ db: drizzle(pool) as unknown as MySqlDatabaseLike, registry })

beforeAll(async () => {
  await pool.query("DROP TABLE IF EXISTS cc_widgets")
  await pool.query("DROP TABLE IF EXISTS cc_idempotency")
  await pool.query(crudIdempotencyDdl("cc_idempotency"))
  await pool.query("CREATE TABLE cc_widgets (id VARCHAR(100) PRIMARY KEY, tenant_id VARCHAR(100) NOT NULL, name VARCHAR(255) NOT NULL, status VARCHAR(50) NOT NULL, quantity BIGINT NOT NULL, active BOOLEAN NOT NULL, note VARCHAR(255), version BIGINT NOT NULL) ENGINE=InnoDB")
})
afterAll(async () => {
  await pool.query("DROP TABLE IF EXISTS cc_widgets")
  await pool.query("DROP TABLE IF EXISTS cc_idempotency")
  await pool.end()
})

// The real idempotency store: the replay checks run against receipts committed in the operation's transaction.
const idempotencyStore = createDrizzleMySqlIdempotencyStore<unknown>(drizzle(pool) as unknown as MySqlDatabaseLike, idempotency)
defineCrudClientSuite("MySQL", { provider: () => provider, idempotencyPort: () => idempotencyStore })
defineCustomEndpointsSuite("MySQL", { provider: () => provider, idempotencyPort: () => idempotencyStore })
