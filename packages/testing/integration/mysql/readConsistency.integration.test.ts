import { bigint, mysqlTable, varchar } from "drizzle-orm/mysql-core"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import mysql from "mysql2/promise"
import { drizzle } from "drizzle-orm/mysql2"
import { createDrizzleMySqlPersistenceProvider, createMySqlReplicationLagPort, DrizzleMySqlEntityRegistry, mySqlDatasourceCapabilities, type MySqlDatabaseLike } from "@xonava/adapters/drizzle-mysql"
import { assertDatasourceReadCapabilities, type EntityDescriptor, type RepositoryReadSource } from "@xonava/core/persistence"
import { runReadConsistencyContractTests } from "../../src/contracts/read-consistency.js"
import { mysqlCertificationUrl } from "./database.js"

const items = mysqlTable("rc_items", { id: varchar("id", { length: 100 }).primaryKey(), name: varchar("name", { length: 255 }).notNull(), version: bigint("version", { mode: "number" }).notNull() })
const descriptor: EntityDescriptor<Record<string, unknown>> = {
  name: "RcItem",
  primaryKey: "id",
  fields: { id: { type: "string" }, name: { type: "string" }, version: { type: "integer" } },
}
const pool = mysql.createPool({ uri: mysqlCertificationUrl(), connectionLimit: 6 })
const db = drizzle(pool) as unknown as MySqlDatabaseLike
const registry = new DrizzleMySqlEntityRegistry().register(descriptor as never, items, { id: items.id, name: items.name, version: items.version } as never)
beforeAll(async () => {
  await pool.query("DROP TABLE IF EXISTS rc_items")
  await pool.query("CREATE TABLE rc_items (id VARCHAR(100) PRIMARY KEY, name VARCHAR(255) NOT NULL, version BIGINT NOT NULL) ENGINE=InnoDB")
})
afterAll(async () => { await pool.query("DROP TABLE IF EXISTS rc_items"); await pool.end() })

runReadConsistencyContractTests("MySQL", {
  provider: (readSource?: RepositoryReadSource) => createDrizzleMySqlPersistenceProvider({ db, registry, ...(readSource ? { readSource } : {}) }),
  descriptor,
  idField: "id",
  row: (id) => ({ id, name: "n", version: 1 }),
  interactiveTransactions: true,
  lagPort: createMySqlReplicationLagPort(db),
  // A server that replicates from nobody cannot tell it is current: its port proves nothing, so a primary never needs one.
  primaryLag: "unknown",
})

describe("MySQL replication lag and capabilities", () => {
  const scripted = (rows: Record<string, unknown>[], failFirst = false) => {
    const statements: string[] = []
    return { statements, db: { execute: async (query: { queryChunks?: { value?: string[] }[] }) => {
      const text = query.queryChunks?.map(chunk => chunk.value?.join("") ?? "").join("") ?? ""
      statements.push(text)
      if (failFirst && statements.length === 1) throw new Error("You have an error in your SQL syntax")
      return [rows, []]
    } } as never }
  }
  const replicating = { Replica_IO_Running: "Yes", Replica_SQL_Running: "Yes", Seconds_Behind_Source: 3 }
  it("reports a running replica's seconds behind its source in milliseconds", async () => {
    const fake = scripted([replicating])
    expect(await createMySqlReplicationLagPort(fake.db, () => 9).readLag()).toEqual({ kind: "lag", lagMs: 3000, observedAtMs: 9 })
    expect(fake.statements).toEqual(["SHOW REPLICA STATUS"])
  })
  it("falls back to the pre-8.0.22 statement and column names", async () => {
    const fake = scripted([{ Slave_IO_Running: "Yes", Slave_SQL_Running: "Yes", Seconds_Behind_Master: 0 }], true)
    expect(await createMySqlReplicationLagPort(fake.db, () => 1).readLag()).toEqual({ kind: "lag", lagMs: 0, observedAtMs: 1 })
    expect(fake.statements).toEqual(["SHOW REPLICA STATUS", "SHOW SLAVE STATUS"])
  })
  it("proves nothing when the server is not a replica, replication is stopped, or the lag is NULL or negative", async () => {
    for (const rows of [[], [{ ...replicating, Replica_IO_Running: "No" }], [{ ...replicating, Replica_SQL_Running: "Connecting" }], [{ ...replicating, Seconds_Behind_Source: null }], [{ ...replicating, Seconds_Behind_Source: -1 }], [{ Replica_IO_Running: "Yes", Replica_SQL_Running: "Yes" }]]) {
      expect(await createMySqlReplicationLagPort(scripted(rows).db).readLag(), JSON.stringify(rows)).toEqual({ kind: "unknown" })
    }
  })
  it("declares capabilities a router can use: a primary proves transaction, a replica only eventual and bounded-stale", () => {
    expect(assertDatasourceReadCapabilities(mySqlDatasourceCapabilities(), undefined)).toBe("primary")
    expect(mySqlDatasourceCapabilities().readConsistency).toContain("transaction")
    expect(assertDatasourceReadCapabilities(mySqlDatasourceCapabilities({ replica: true }), createMySqlReplicationLagPort(db))).toBe("replica")
    expect(mySqlDatasourceCapabilities({ replica: true })).toMatchObject({ readConsistency: ["eventual", "bounded-stale"], writable: false })
  })
})
