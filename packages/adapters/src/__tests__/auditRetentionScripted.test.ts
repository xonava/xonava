import { describe, expect, it } from "vitest"
import { integer, sqliteTable, text } from "drizzle-orm/sqlite-core"
import { pgTable, text as pgText, timestamp } from "drizzle-orm/pg-core"
import { datetime, mysqlTable, varchar } from "drizzle-orm/mysql-core"
import { ConfigurationError } from "@xonava/core/domain"
import { DrizzlePgAuditRetention, createDrizzlePgAuditRetention } from "../drizzle-pg/drizzleAuditRetention"
import { DrizzleMySqlAuditRetention, createDrizzleMySqlAuditRetention } from "../drizzle-mysql/drizzleAuditRetention"
import { DrizzleD1AuditRetention, createDrizzleD1AuditRetention } from "../drizzle-d1/drizzleAuditRetention"
import { isMySqlDeadlock } from "../drizzle-mysql/mysqlUtils"
import { createScriptedDb } from "./support/scriptedDb"

const deletes = (ops: readonly { kind: string; where?: { sql: string; params: readonly unknown[] } }[]) => ops.filter((op) => op.kind === "delete").map((op) => op.where!)

describe("PostgreSQL audit retention", () => {
  const audit = pgTable("audit", { id: pgText("id").primaryKey(), createdAt: timestamp("created_at", { withTimezone: true }).notNull() })

  it("deletes a once-evaluated SKIP LOCKED batch judged by the database clock", async () => {
    const scripted = createScriptedDb("pg", () => ({ rowCount: 4 }))
    expect(await new DrizzlePgAuditRetention(scripted.db as never, audit).prune({ olderThanMs: 60_000, limit: 9 })).toEqual({ deleted: 4 })
    expect(deletes(scripted.ops)).toEqual([{
      sql: "\"audit\".\"id\" = ANY(ARRAY(SELECT \"audit\".\"id\" FROM \"audit\" WHERE \"audit\".\"created_at\" < now() - ($1 * interval '1 millisecond') LIMIT $2 FOR UPDATE SKIP LOCKED)) AND \"audit\".\"created_at\" < now() - ($3 * interval '1 millisecond')",
      params: [60_000, 9, 60_000],
    }])
  })

  it("requires an id and a timestamp createdAt, and validates before querying", async () => {
    const message = "PostgreSQL audit retention requires an id column and a timestamp createdAt column"
    expect(() => new DrizzlePgAuditRetention({} as never, pgTable("a", { createdAt: timestamp("c") }))).toThrow(new ConfigurationError(message))
    expect(() => new DrizzlePgAuditRetention({} as never, pgTable("a", { id: pgText("id") }))).toThrow(message)
    expect(() => new DrizzlePgAuditRetention({} as never, pgTable("a", { id: pgText("id"), createdAt: pgText("c") }))).toThrow(message)
    expect(() => new DrizzlePgAuditRetention({} as never, pgTable("a", { id: pgText("id"), createdAt: timestamp("c", { mode: "string" }) }))).not.toThrow()
    const scripted = createScriptedDb("pg", () => ({ rowCount: 0 }))
    await expect(new DrizzlePgAuditRetention(scripted.db as never, audit).prune({ olderThanMs: 0 })).rejects.toBeInstanceOf(ConfigurationError)
    expect(scripted.ops).toEqual([])
    await new DrizzlePgAuditRetention(scripted.db as never, audit).prune({ olderThanMs: 5 })
    expect(deletes(scripted.ops)[0]!.params).toEqual([5, 1000, 5])
  })
})

describe("MySQL audit retention", () => {
  const audit = mysqlTable("audit", { id: varchar("id", { length: 100 }).primaryKey(), createdAt: datetime("created_at", { mode: "date", fsp: 3 }).notNull() })
  const header = (affectedRows: number) => [{ affectedRows }, undefined]

  it("deletes an id-ordered batch judged by the database clock", async () => {
    const scripted = createScriptedDb("mysql", () => header(3))
    expect(await new DrizzleMySqlAuditRetention(scripted.db as never, audit).prune({ olderThanMs: 60_000, limit: 7 })).toEqual({ deleted: 3 })
    expect(deletes(scripted.ops)).toEqual([{ sql: "`audit`.`created_at` < TIMESTAMPADD(MICROSECOND, ? * 1000, UTC_TIMESTAMP(3)) ORDER BY `audit`.`id` LIMIT 7", params: [-60_000] }])
  })

  it("retries a deadlock up to five times, then rethrows; other errors are not retried", async () => {
    let failures = 5
    const recovered = createScriptedDb("mysql", () => { if (failures-- > 0) throw Object.assign(new Error("deadlock"), { cause: { errno: 1213 } }); return header(1) })
    expect(await new DrizzleMySqlAuditRetention(recovered.db as never, audit).prune({ olderThanMs: 1 })).toEqual({ deleted: 1 })
    expect(deletes(recovered.ops)).toHaveLength(6)
    const stuck = createScriptedDb("mysql", () => { throw Object.assign(new Error("deadlock"), { code: "ER_LOCK_DEADLOCK" }) })
    await expect(new DrizzleMySqlAuditRetention(stuck.db as never, audit).prune({ olderThanMs: 1 })).rejects.toThrow("deadlock")
    expect(deletes(stuck.ops)).toHaveLength(6)
    const broken = createScriptedDb("mysql", () => { throw new Error("boom") })
    await expect(new DrizzleMySqlAuditRetention(broken.db as never, audit).prune({ olderThanMs: 1 })).rejects.toThrow("boom")
    expect(deletes(broken.ops)).toHaveLength(1)
  })

  it("requires an id and a datetime createdAt", () => {
    const message = "MySQL audit retention requires an id column and a datetime or timestamp createdAt column"
    expect(() => new DrizzleMySqlAuditRetention({} as never, mysqlTable("a", { id: varchar("id", { length: 9 }), createdAt: varchar("c", { length: 9 }) }))).toThrow(new ConfigurationError(message))
    expect(() => new DrizzleMySqlAuditRetention({} as never, mysqlTable("a", { createdAt: datetime("c") }))).toThrow(message)
    expect(() => new DrizzleMySqlAuditRetention({} as never, mysqlTable("a", { id: varchar("id", { length: 9 }) }))).toThrow(message)
  })
})

describe("D1 audit retention", () => {
  const now = "CAST((julianday('now') - 2440587.5) * 86400000 + ? AS INTEGER)"
  const cases = [
    ["ISO text", text("created_at"), `strftime('%Y-%m-%dT%H:%M:%fZ', ${now} / 1000.0, 'unixepoch')`],
    ["epoch milliseconds", integer("created_at"), now],
    ["timestamp_ms", integer("created_at", { mode: "timestamp_ms" }), now],
    ["timestamp seconds", integer("created_at", { mode: "timestamp" }), `(${now} / 1000)`],
  ] as const

  for (const [name, column, cutoff] of cases) {
    it(`compares a ${name} createdAt with the cutoff in its own representation`, async () => {
      const audit = sqliteTable("audit", { id: text("id").primaryKey(), createdAt: column })
      const scripted = createScriptedDb("sqlite", () => ({ meta: { changes: 2 } }))
      expect(await new DrizzleD1AuditRetention(scripted.db as never, audit).prune({ olderThanMs: 60_000, limit: 5 })).toEqual({ deleted: 2 })
      const expired = `"audit"."created_at" < ${cutoff}`
      expect(deletes(scripted.ops)).toEqual([{ sql: `"audit"."id" IN (SELECT "audit"."id" FROM "audit" WHERE ${expired} LIMIT ?) AND ${expired}`, params: [-60_000, 5, -60_000] }])
    })
  }

  it("requires an id and a supported createdAt", () => {
    expect(() => new DrizzleD1AuditRetention({} as never, sqliteTable("a", { createdAt: text("c") }))).toThrow(new ConfigurationError("D1 audit retention requires an id column and a createdAt column"))
    expect(() => new DrizzleD1AuditRetention({} as never, sqliteTable("a", { id: text("id") }))).toThrow("D1 audit retention requires an id column and a createdAt column")
    expect(() => new DrizzleD1AuditRetention({} as never, sqliteTable("a", { id: text("id"), createdAt: integer("c", { mode: "boolean" }) }))).toThrow(expect.objectContaining({ code: "CONFIGURATION_ERROR", message: expect.stringContaining("D1 audit retention requires a text, integer or timestamp createdAt column") }))
  })
})

describe("audit retention factories", () => {
  it("build the dialect's retention store", () => {
    expect(createDrizzlePgAuditRetention({} as never, pgTable("a", { id: pgText("id"), createdAt: timestamp("c") }))).toBeInstanceOf(DrizzlePgAuditRetention)
    expect(createDrizzleMySqlAuditRetention({} as never, mysqlTable("a", { id: varchar("id", { length: 9 }), createdAt: datetime("c") }))).toBeInstanceOf(DrizzleMySqlAuditRetention)
    expect(createDrizzleD1AuditRetention({} as never, sqliteTable("a", { id: text("id"), createdAt: text("c") }))).toBeInstanceOf(DrizzleD1AuditRetention)
  })
})

describe("isMySqlDeadlock", () => {
  it("recognizes errno 1213 or ER_LOCK_DEADLOCK within the first five errors of the cause chain", () => {
    const deadlock = { errno: 1213 }
    expect(isMySqlDeadlock(deadlock)).toBe(true)
    expect(isMySqlDeadlock({ code: "ER_LOCK_DEADLOCK" })).toBe(true)
    let chained: unknown = deadlock
    for (let depth = 1; depth < 5; depth++) chained = { cause: chained }
    expect(isMySqlDeadlock(chained)).toBe(true)
    expect(isMySqlDeadlock({ cause: chained })).toBe(false)
  })

  it("rejects other errors and non-objects", () => {
    for (const value of [null, undefined, "deadlock", 1213, { errno: 1205 }, { code: "ER_LOCK_WAIT_TIMEOUT" }, { cause: "x" }, { cause: { errno: 1062 } }]) {
      expect(isMySqlDeadlock(value), JSON.stringify(value)).toBe(false)
    }
  })
})
