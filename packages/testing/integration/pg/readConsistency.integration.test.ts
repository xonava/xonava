import pg from "pg"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { drizzle } from "drizzle-orm/node-postgres"
import { pgTable, text, bigint } from "drizzle-orm/pg-core"
import { createDrizzlePersistenceProvider, createPgReplicationLagPort, DrizzleEntityRegistry, pgDatasourceCapabilities } from "@xonava/adapters/drizzle-pg"
import { assertDatasourceReadCapabilities, type EntityDescriptor, type RepositoryReadSource } from "@xonava/core/persistence"
import { runReadConsistencyContractTests } from "../../src/contracts/read-consistency.js"
import { pgCertificationUrl } from "./database.js"

const items = pgTable("rc_items", { id: text("id").primaryKey(), name: text("name").notNull(), version: bigint("version", { mode: "number" }).notNull() })
const descriptor: EntityDescriptor<Record<string, unknown>> = {
  name: "RcItem",
  primaryKey: "id",
  fields: { id: { type: "string" }, name: { type: "string" }, version: { type: "integer" } },
}
const pool = new pg.Pool({ connectionString: pgCertificationUrl(), max: 6 })
const db = drizzle(pool)
const registry = new DrizzleEntityRegistry().register(descriptor as never, items, { id: items.id, name: items.name, version: items.version } as never)
beforeAll(async () => {
  await pool.query("DROP TABLE IF EXISTS rc_items")
  await pool.query("CREATE TABLE rc_items (id text PRIMARY KEY, name text NOT NULL, version bigint NOT NULL)")
})
afterAll(async () => { await pool.query("DROP TABLE IF EXISTS rc_items"); await pool.end() })

runReadConsistencyContractTests("PostgreSQL", {
  provider: (readSource?: RepositoryReadSource) => createDrizzlePersistenceProvider({ db: db as never, registry, ...(readSource ? { readSource } : {}) }),
  descriptor,
  idField: "id",
  row: (id) => ({ id, name: "n", version: 1 }),
  interactiveTransactions: true,
  lagPort: createPgReplicationLagPort(db as never),
  primaryLag: "zero",
})

describe("PostgreSQL replication lag and capabilities", () => {
  it("reports zero lag on a primary and unknown for a replica that replayed nothing", async () => {
    expect(await createPgReplicationLagPort(db as never).readLag()).toMatchObject({ kind: "lag", lagMs: 0 })
    // A scripted replica: pg_is_in_recovery() is true and nothing has been replayed yet.
    const replicaThatReplayedNothing = { execute: async () => ({ rows: [{ lag_ms: null }] }) }
    expect(await createPgReplicationLagPort(replicaThatReplayedNothing as never).readLag()).toEqual({ kind: "unknown" })
    expect(await createPgReplicationLagPort({ execute: async () => ({ rows: [{ lag_ms: "1500.5" }] }) } as never, () => 7).readLag()).toEqual({ kind: "lag", lagMs: 1500.5, observedAtMs: 7 })
    expect(await createPgReplicationLagPort({ execute: async () => [{ lag_ms: 3 }] } as never, () => 7).readLag()).toEqual({ kind: "lag", lagMs: 3, observedAtMs: 7 })
    expect(await createPgReplicationLagPort({ execute: async () => ({ rows: [{ lag_ms: -1 }] }) } as never).readLag()).toEqual({ kind: "unknown" })
    expect(await createPgReplicationLagPort({ execute: async () => ({}) } as never).readLag()).toEqual({ kind: "unknown" })
  })
  it("declares capabilities a router can use: a primary proves transaction, a replica only eventual and bounded-stale", () => {
    expect(assertDatasourceReadCapabilities(pgDatasourceCapabilities(), undefined)).toBe("primary")
    expect(pgDatasourceCapabilities().readConsistency).toContain("transaction")
    expect(assertDatasourceReadCapabilities(pgDatasourceCapabilities({ replica: true }), createPgReplicationLagPort(db as never))).toBe("replica")
    expect(pgDatasourceCapabilities({ replica: true })).toMatchObject({ readConsistency: ["eventual", "bounded-stale"], writable: false })
    expect(() => assertDatasourceReadCapabilities(pgDatasourceCapabilities({ replica: true }), undefined)).toThrow(/lag port/)
  })
})
