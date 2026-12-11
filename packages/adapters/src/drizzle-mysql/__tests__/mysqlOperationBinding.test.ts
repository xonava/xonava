import { describe, expect, it } from "vitest"
import { ConfigurationError } from "@xonava/core/domain"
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

  it("binds an array value as a list, as mysql2 does, so `IN (?)` keeps one pair of parentheses (and a nested array becomes a row list)", async () => {
    const { calls, db } = recorder()
    await mySqlPoolOverDatabase(db, true).query("DELETE FROM t WHERE id IN (?) AND a=?", [["x", "y", "z"], 1])
    await mySqlPoolOverDatabase(db, true).query("INSERT INTO t VALUES ?", [[[1, "a"], [2, "b"]]])
    await mySqlPoolOverDatabase(db, true).query("SELECT ?", [["only"]])
    expect(calls).toEqual([
      { sql: "DELETE FROM t WHERE id IN (?, ?, ?) AND a=?", params: ["x", "y", "z", 1] },
      { sql: "INSERT INTO t VALUES (?, ?), (?, ?)", params: [1, "a", 2, "b"] },
      { sql: "SELECT ?", params: ["only"] },
    ])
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

  it("refuses transaction control outside a transaction, so a write cannot run statement by statement", async () => {
    const { calls, db } = recorder()
    const connection = await mySqlPoolOverDatabase(db, false).getConnection()
    for (const act of [() => connection.beginTransaction(), () => connection.commit(), () => connection.rollback()]) {
      await expect(act()).rejects.toBeInstanceOf(ConfigurationError)
      await expect(act()).rejects.toThrow("outside the operation's transaction")
    }
    await connection.query("SELECT 1")
    expect(calls.map((call) => call.sql)).toEqual(["SELECT 1"])
  })

  it.each([
    "BEGIN", "begin work", "START TRANSACTION", "START TRANSACTION READ ONLY", "COMMIT", "COMMIT WORK", "ROLLBACK", "ROLLBACK TO SAVEPOINT a",
    "SAVEPOINT a", "RELEASE SAVEPOINT a", "SET TRANSACTION ISOLATION LEVEL SERIALIZABLE", "SET SESSION TRANSACTION READ ONLY", "SET autocommit = 0",
    "SET @@autocommit = 0", "SET @@session.transaction_isolation = 'SERIALIZABLE'", "XA START 'x'", "LOCK TABLES t WRITE", "UNLOCK TABLES",
    "/* c */ commit", "-- c\nBEGIN", "# c\nrollback", "UPDATE t SET a = 1; COMMIT",
  ])("refuses the transaction-control text %j rather than running it raw", async (text) => {
    const { calls, db } = recorder()
    const pool = mySqlPoolOverDatabase(db, true)
    await expect((await pool.getConnection()).query(text)).rejects.toBeInstanceOf(ConfigurationError)
    await expect(pool.query(text)).rejects.toBeInstanceOf(ConfigurationError)
    expect(calls).toEqual([])
  })

  it("does not take a statement that only mentions a control word for control", async () => {
    const { calls, db } = recorder()
    const pool = mySqlPoolOverDatabase(db, true)
    for (const text of ["SELECT 'commit'", "UPDATE begin_log SET a = 1", "SELECT RELEASE_LOCK('a')", "SELECT * FROM t -- COMMIT", "SET @a = 1"]) await pool.query(text)
    expect(calls).toHaveLength(5)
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

  it("treats a root session as not in a transaction and refuses transaction control on it", async () => {
    const { calls, db } = recorder()
    const persistence = {} as never
    mySqlSessions.register(persistence, db as never)
    const { pool } = bindMySqlAdminPorts(({ pool: p }) => ({ pool: p })).bind(persistence)
    const connection = await pool.getConnection()
    await expect(connection.beginTransaction()).rejects.toBeInstanceOf(ConfigurationError)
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
