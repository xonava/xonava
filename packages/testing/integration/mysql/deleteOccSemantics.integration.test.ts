import mysql from "mysql2/promise"
import { drizzle } from "drizzle-orm/mysql2"
import { int, mysqlTable, varchar } from "drizzle-orm/mysql-core"
import { afterAll, beforeAll, describe } from "vitest"
import { createDrizzleMySqlPersistenceProvider, createDrizzleMySqlRepository, DrizzleMySqlEntityRegistry } from "@xonava/adapters/drizzle-mysql"
import type { VersionedEntityDescriptor } from "@xonava/core/persistence"
import { mysqlCertificationUrl, uniqueMySqlDatabase } from "./database.js"
import { defineDeleteOccSemantics, defineDeleteWhereCap, defineInsertRoundTrips, type OccItem, type OccRepository } from "../shared/deleteOccSemantics.js"

const DATABASE = uniqueMySqlDatabase("delete_occ")
const items = mysqlTable("items", { id: varchar("id", { length: 100 }).primaryKey(), name: varchar("name", { length: 100 }).notNull(), version: int("version").notNull() })
const plainEntity = { name: "items", primaryKey: "id", fields: { id: { type: "string" }, name: { type: "string" }, version: { type: "number" } } } as never
const entity: VersionedEntityDescriptor<OccItem> = { name: "items", primaryKey: "id", versionField: "version", fields: { id: { type: "string" }, name: { type: "string" }, version: { type: "number" } } }

function databaseUrl(): string {
  const url = new URL(mysqlCertificationUrl())
  url.pathname = `/${DATABASE}`
  return url.toString()
}

describe("MySQL delete with optimistic concurrency", () => {
  const pool = mysql.createPool({ uri: databaseUrl(), connectionLimit: 4 })
  const repo = createDrizzleMySqlRepository<OccItem>({ db: drizzle(pool) as never, table: items, entity, columnMap: { id: items.id, name: items.name, version: items.version } as never }) as unknown as OccRepository
  beforeAll(async () => {
    const admin = mysql.createPool({ uri: mysqlCertificationUrl(), connectionLimit: 2 })
    await admin.query(`DROP DATABASE IF EXISTS \`${DATABASE}\``)
    await admin.query(`CREATE DATABASE \`${DATABASE}\``)
    await admin.end()
    await pool.query("CREATE TABLE items (id VARCHAR(100) PRIMARY KEY, name VARCHAR(100) NOT NULL, version INT NOT NULL) ENGINE=InnoDB")
  })
  afterAll(async () => {
    await pool.end()
    const admin = mysql.createPool({ uri: mysqlCertificationUrl(), connectionLimit: 2 })
    await admin.query(`DROP DATABASE IF EXISTS \`${DATABASE}\``)
    await admin.end()
  })
  const driver: Parameters<typeof defineDeleteOccSemantics>[0] = { label: "mysql", repo: () => repo, reset: async () => { await pool.query("DELETE FROM items") }, bump: async (id) => { await pool.query("UPDATE items SET version = version + 1 WHERE id = ?", [id]) },
    plain: () => driver.counted().repo,
    counted: () => { let n = 0; const counted = createDrizzleMySqlRepository<OccItem>({ db: drizzle(pool, { logger: { logQuery: () => { n += 1 } } }) as never, table: items, entity: plainEntity, columnMap: { id: items.id, name: items.name, version: items.version } as never }) as unknown as OccRepository; return { repo: counted, statements: () => n } },
    ids: async () => ((await pool.query("SELECT id FROM items ORDER BY id"))[0] as { id: string }[]).map((row) => row.id) }
  defineDeleteOccSemantics(driver)
  defineDeleteWhereCap(driver)
  defineInsertRoundTrips({ label: "mysql", insertStatements: 2, reset: driver.reset, provided: () => { let n = 0; const registry = new DrizzleMySqlEntityRegistry().register(plainEntity, items as never, { id: items.id, name: items.name, version: items.version } as never); const provider = createDrizzleMySqlPersistenceProvider({ db: drizzle(pool, { logger: { logQuery: () => { n += 1 } } }) as never, registry }); return { repo: provider.repository(plainEntity) as unknown as OccRepository, statements: () => n } } })
})
