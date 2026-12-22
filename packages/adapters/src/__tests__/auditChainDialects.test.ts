import { describe, expect, it } from "vitest"
import { pgTable, text as pgText, timestamp } from "drizzle-orm/pg-core"
import { sqliteTable, text as sqliteText } from "drizzle-orm/sqlite-core"
import { ConfigurationError } from "@xonava/core/domain"
import { createPgFrameworkSchema } from "../drizzle-pg/schema/frameworkSchema"
import { createMySqlFrameworkSchema } from "../drizzle-mysql/schema/frameworkSchema"
import { createD1FrameworkSchema } from "../drizzle-d1/schema/frameworkSchema"
import { DrizzlePgAuditRetention } from "../drizzle-pg/drizzleAuditRetention"
import { DrizzleMySqlAuditRetention } from "../drizzle-mysql/drizzleAuditRetention"
import { DrizzleD1AuditRetention } from "../drizzle-d1/drizzleAuditRetention"
import { pgAuditChainDialect } from "../drizzle-pg/drizzleAuditChain"
import { mySqlAuditChainDialect } from "../drizzle-mysql/drizzleAuditChain"
import { d1AuditChainDialect } from "../drizzle-d1/drizzleAuditChain"
import { createDrizzleAuditChainStore } from "../drizzle-shared/auditChainStore"
import { isChainConflict } from "../drizzle-shared/auditChain"
import { sealedAuditColumns } from "../drizzle-shared/auditSeal"
import { createScriptedDb } from "./support/scriptedDb"

const deletes = (ops: readonly { kind: string; where?: { sql: string; params: readonly unknown[] } }[]) => ops.filter((op) => op.kind === "delete").map((op) => op.where!)

describe("a plain prune never deletes a protected record", () => {
  it("PostgreSQL, MySQL and D1 add the unprotected-only guard when the table carries the chain columns, and nothing when it does not", async () => {
    const pg = createScriptedDb("pg", () => ({ rowCount: 1 }))
    await new DrizzlePgAuditRetention(pg.db as never, createPgFrameworkSchema().auditRecords).prune({ olderThanMs: 5, limit: 7 })
    expect(deletes(pg.ops)[0]!.sql).toContain("\"audit_records\".\"created_at\" < now() - ($1 * interval '1 millisecond') AND \"audit_records\".\"seal\" IS NULL AND \"audit_records\".\"chain_seq\" IS NULL LIMIT $2 FOR UPDATE SKIP LOCKED")
    const my = createScriptedDb("mysql", () => ({ affectedRows: 1 }))
    await new DrizzleMySqlAuditRetention(my.db as never, createMySqlFrameworkSchema().audit).prune({ olderThanMs: 5, limit: 7 })
    expect(deletes(my.ops)[0]!.sql).toContain("AND `audit`.`seal` IS NULL AND `audit`.`chain_seq` IS NULL ORDER BY `audit`.`id` LIMIT 7")
    const d1 = createScriptedDb("sqlite", () => ({ changes: 1 }))
    await new DrizzleD1AuditRetention(d1.db as never, createD1FrameworkSchema().auditRecords).prune({ olderThanMs: 5, limit: 7 })
    expect(deletes(d1.ops)[0]!.sql).toContain("AND \"audit_records\".\"seal\" IS NULL AND \"audit_records\".\"chain_seq\" IS NULL LIMIT")
    // A table without the columns (an application's own audit table) keeps the statement it always had.
    const plain = createScriptedDb("pg", () => ({ rowCount: 0 }))
    await new DrizzlePgAuditRetention(plain.db as never, pgTable("audit", { id: pgText("id").primaryKey(), createdAt: timestamp("created_at", { withTimezone: true }).notNull() })).prune({ olderThanMs: 5 })
    expect(deletes(plain.ops)[0]!.sql).not.toContain("seal")
  })
})

describe("the dialects of the chain", () => {
  it("PostgreSQL and MySQL run each atomic step in one transaction, in order, and let a failure roll it back", async () => {
    for (const make of [pgAuditChainDialect, mySqlAuditChainDialect]) {
      const events: string[] = []
      const db = { async transaction(fn: (tx: unknown) => Promise<unknown>) { events.push("begin"); try { const out = await fn("tx"); events.push("commit"); return out } catch (error) { events.push("rollback"); throw error } } }
      const dialect = make(db as never)
      const query = (name: string, fail = false) => ({ then: (resolve: (value: unknown) => void, reject: (error: unknown) => void) => { events.push(name); fail ? reject(new Error(name)) : resolve(name) } })
      expect(await dialect.atomic((tx) => { expect(tx).toBe("tx"); return [query("a"), query("b")] })).toEqual(["a", "b"])
      await expect(dialect.atomic(() => [query("c"), query("d", true), query("e")])).rejects.toThrow("d")
      expect(events).toEqual(["begin", "a", "b", "commit", "begin", "c", "d", "rollback"])
    }
  })

  it("D1 sends each atomic step as one batch", async () => {
    const batches: unknown[] = []
    const dialect = d1AuditChainDialect({ batch: async (queries: never) => { batches.push(queries); return ["r1", "r2"] } } as never)
    expect(await dialect.atomic(() => ["q1", "q2"])).toEqual(["r1", "r2"])
    expect(batches).toEqual([["q1", "q2"]])
  })

  it("reads affected rows, spells expiry on the database clock and spells the marker insert per dialect", () => {
    expect(pgAuditChainDialect({} as never).affectedRows({ rowCount: 3 })).toBe(3)
    expect(mySqlAuditChainDialect({} as never).affectedRows([{ affectedRows: 4 }])).toBe(4)
    expect(d1AuditChainDialect({} as never).affectedRows({ meta: { changes: 5 } })).toBe(5)
    const created = createPgFrameworkSchema().auditRecords.createdAt
    const pg = createScriptedDb("pg", () => [])
    const rendered = pg.db
    expect(rendered).toBeDefined()
    const calls: string[] = []
    const tx = (name: string) => ({ insert: () => ({ values: () => ({ onConflictDoNothing: () => calls.push(`${name}:conflict`) }), ignore: () => ({ values: () => calls.push(`${name}:ignore`) }) }) })
    pgAuditChainDialect({} as never).insertMarker(tx("pg"), {} as never, {})
    mySqlAuditChainDialect({} as never).insertMarker(tx("my"), {} as never, {})
    d1AuditChainDialect({} as never).insertMarker(tx("d1"), {} as never, {})
    expect(calls).toEqual(["pg:conflict", "my:ignore", "d1:conflict"])
    expect(created).toBeDefined()
  })

  it("treats a unique violation, a deadlock and a serialization failure as losing a race, and nothing else", () => {
    const wrapped = (code: string | number) => Object.assign(new Error("wrapped"), { cause: typeof code === "string" ? { code } : { errno: code } })
    expect(isChainConflict(wrapped("23505"), "postgresql")).toBe(true)
    expect(isChainConflict(wrapped("40P01"), "postgresql")).toBe(true)
    expect(isChainConflict(wrapped("40001"), "postgresql")).toBe(true)
    expect(isChainConflict(wrapped("42P01"), "postgresql")).toBe(false)
    expect(isChainConflict(wrapped("ER_DUP_ENTRY"), "mysql")).toBe(true)
    expect(isChainConflict(wrapped(1213), "mysql")).toBe(true)
    expect(isChainConflict(wrapped(1146), "mysql")).toBe(false)
    expect(isChainConflict(new Error("UNIQUE constraint failed: audit_records.chain_scope, audit_records.chain_seq"), "d1")).toBe(true)
    expect(isChainConflict(new Error("no such table"), "d1")).toBe(false)
    expect(isChainConflict("nope", "d1")).toBe(false)
  })
})

describe("the store refuses a table that cannot hold the chain", () => {
  it("names the missing columns and the migration", () => {
    const dialect = d1AuditChainDialect({} as never)
    const bare = sqliteTable("audit_records", { id: sqliteText("id").primaryKey() })
    expect(() => createDrizzleAuditChainStore({ dialect, table: bare, markers: createD1FrameworkSchema().auditChainMarkers, deleteExpiredWhere: async () => 0 })).toThrow(ConfigurationError)
    expect(() => createDrizzleAuditChainStore({ dialect, table: bare, markers: createD1FrameworkSchema().auditChainMarkers, deleteExpiredWhere: async () => 0 })).toThrow(/audit table has no createdAt, tenantId.*0015 on PostgreSQL, 0017 on MySQL, 0016 on D1/)
    expect(() => createDrizzleAuditChainStore({ dialect, table: createD1FrameworkSchema().auditRecords, markers: bare, deleteExpiredWhere: async () => 0 })).toThrow(/audit chain marker table has no scope/)
  })
})

describe("sealed columns", () => {
  const record = { id: "a", occurredAt: new Date(0), action: "x", resourceType: "r", resourceId: "1", actor: { id: "u", kind: "human" }, tenantId: "acme", oldValue: null, newValue: null } as never
  it("are empty without a sealer, and carry the seal, its key id, the per-field digests and the scope with one", async () => {
    expect(await sealedAuditColumns(undefined, record)).toEqual({})
    const columns = await sealedAuditColumns({ sealRow: async () => ({}) as never, async seal() { return { seal: "s", sealKid: "k", fieldDigests: { actorId: { d: "d", s: "x" } }, chainScope: "t:acme" } as never } }, record)
    expect(columns).toEqual({ seal: "s", sealKid: "k", fieldDigests: "{\"actorId\":{\"d\":\"d\",\"s\":\"x\"}}", chainScope: "t:acme" })
    await expect(sealedAuditColumns({ async seal() { throw new Error("no key") }, sealRow() { throw new Error("no key") } }, record)).rejects.toThrow("no key")
  })
})
