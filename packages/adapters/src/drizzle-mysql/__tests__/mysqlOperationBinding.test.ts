import { describe, expect, it } from "vitest"
import { MySqlDialect } from "drizzle-orm/mysql-core"
import type { SQL } from "drizzle-orm"
import { mySqlPoolOverDatabase, bindMySqlAdminPorts } from "../mysqlOperationBinding"
import { mySqlSessions, mySqlTransactionScopes } from "../mysqlSessions"
import { DrizzleMySqlAuditSink } from "../drizzleAuditSink"

const dialect = new MySqlDialect()
function recorder() {
  const calls: { sql: string; params: unknown[] }[] = []
  return { calls, db: { execute: async (query: SQL) => { const built = dialect.sqlToQuery(query); calls.push({ sql: built.sql, params: built.params }); return [[{ n: 1 }], []] } } }
}

describe("mySqlPoolOverDatabase", () => {
  it("runs a statement with its values bound as parameters, in order, and returns the driver's [rows, fields]", async () => {
    const { calls, db } = recorder()
    const result = await mySqlPoolOverDatabase(db, true).query("SELECT * FROM t WHERE a=? AND b=?", [1, "x"])
    expect(calls).toEqual([{ sql: "SELECT * FROM t WHERE a=? AND b=?", params: [1, "x"] }])
    expect(result).toEqual([[{ n: 1 }], []])
    await mySqlPoolOverDatabase(db, true).query("SELECT 1")
    expect(calls[1]).toEqual({ sql: "SELECT 1", params: [] })
  })

  it("refuses a statement whose placeholders and values disagree", async () => {
    const { db } = recorder()
    await expect(mySqlPoolOverDatabase(db, true).query("SELECT ?", [])).rejects.toThrow("1 placeholders for 0 values")
    await expect(mySqlPoolOverDatabase(db, true).query("SELECT 1", [1])).rejects.toThrow("0 placeholders for 1 values")
  })

  it("turns a connection's transaction into a savepoint inside the operation's transaction", async () => {
    const { calls, db } = recorder()
    const connection = await mySqlPoolOverDatabase(db, true).getConnection()
    await connection.beginTransaction(); await connection.query("UPDATE t SET a=?", [1]); await connection.commit()
    const name = /SAVEPOINT (\S+)/.exec(calls[0]!.sql)![1]!
    expect(calls.map((call) => call.sql)).toEqual([`SAVEPOINT ${name}`, "UPDATE t SET a=?", `RELEASE SAVEPOINT ${name}`])
    calls.length = 0
    await connection.beginTransaction(); await connection.rollback()
    expect(calls.map((call) => call.sql)).toEqual([`SAVEPOINT ${name}`, `ROLLBACK TO SAVEPOINT ${name}`, `RELEASE SAVEPOINT ${name}`])
    expect(connection.release()).toBeUndefined()
  })

  it("gives every connection its own savepoint name", async () => {
    const { calls, db } = recorder()
    const pool = mySqlPoolOverDatabase(db, true)
    await (await pool.getConnection()).beginTransaction(); await (await pool.getConnection()).beginTransaction()
    expect(calls[0]!.sql).not.toBe(calls[1]!.sql)
  })

  it("issues no transaction control outside a transaction", async () => {
    const { calls, db } = recorder()
    const connection = await mySqlPoolOverDatabase(db, false).getConnection()
    await connection.beginTransaction(); await connection.query("SELECT 1"); await connection.commit(); await connection.rollback()
    expect(calls.map((call) => call.sql)).toEqual(["SELECT 1"])
  })
})

describe("bindMySqlAdminPorts", () => {
  it("declares that it joins the operation's transaction and builds the ports over the persistence's own session", () => {
    const { db } = recorder()
    const persistence = {} as never
    mySqlSessions.register(persistence, db as never)
    mySqlTransactionScopes.add(db)
    const binding = bindMySqlAdminPorts(({ session, pool }) => ({ session, pool }))
    expect(binding.joinsOperationTransaction).toBe(true)
    const bound = binding.bind(persistence)
    expect(bound.session).toBe(db)
    expect(typeof bound.pool.getConnection).toBe("function")
  })

  it("treats a root session as not in a transaction", async () => {
    const { calls, db } = recorder()
    const persistence = {} as never
    mySqlSessions.register(persistence, db as never)
    const { pool } = bindMySqlAdminPorts(({ pool: p }) => ({ pool: p })).bind(persistence)
    const connection = await pool.getConnection()
    await connection.beginTransaction()
    expect(calls).toEqual([])
  })
})

describe("the MySQL audit sink", () => {
  it("hands Drizzle ordinary objects for audit values the framework froze without a prototype", async () => {
    const seen: Record<string, unknown>[] = []
    const db = { insert: () => ({ values: async (values: Record<string, unknown>) => { seen.push(values) } }) }
    const prototypeless = (value: object) => Object.freeze(Object.assign(Object.create(null) as object, value))
    await new DrizzleMySqlAuditSink(db as never, {} as never).write({ id: "a", occurredAt: new Date(0), action: "x", resourceType: "r", resourceId: "1", actor: { id: "u", kind: "user" }, tenantId: null, oldValue: prototypeless({ a: 1 }), newValue: prototypeless({ b: { c: 2 } }) } as never)
    expect(Object.getPrototypeOf(seen[0]!.oldValue)).toBe(Object.prototype)
    expect(seen[0]!.newValue).toEqual({ b: { c: 2 } })
    expect(Object.getPrototypeOf((seen[0]!.newValue as { b: object }).b)).toBe(Object.prototype)
    expect(seen[0]!.metadata).toBeNull()
    await new DrizzleMySqlAuditSink(db as never, {} as never).write({ id: "b", occurredAt: new Date(0), action: "x", resourceType: "r", resourceId: "1", actor: { id: "u", kind: "user" }, tenantId: null, oldValue: null } as never)
    expect(seen[1]!.oldValue).toBeNull()
    expect(seen[1]!.newValue).toBeUndefined()
  })
})
