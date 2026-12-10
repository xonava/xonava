import { describe, expect, it } from "vitest"
import { PgDialect } from "drizzle-orm/pg-core"
import type { SQL } from "drizzle-orm"
import { bindPgAdminPorts, pgPoolOverDatabase } from "../pgOperationBinding"
import { pgRawDatabases, pgSessions } from "../pgSessions"

const dialect = new PgDialect()
function recorder() {
  const calls: { sql: string; params: unknown[] }[] = []
  return { calls, db: { execute: async (query: SQL) => { const built = dialect.sqlToQuery(query); calls.push({ sql: built.sql, params: built.params }); return { rows: [{ n: 1 }], rowCount: 1 } } } }
}

describe("pgPoolOverDatabase", () => {
  it("binds each $n placeholder to its value, wherever it appears and however often", async () => {
    const { calls, db } = recorder()
    const result = await pgPoolOverDatabase(db, true).query("SELECT $2::text, $1, $2 FROM t WHERE a = $1", ["a", "b"])
    expect(calls[0]).toEqual({ sql: "SELECT $1::text, $2, $3 FROM t WHERE a = $4", params: ["b", "a", "b", "a"] })
    expect(result).toEqual({ rows: [{ n: 1 }], rowCount: 1 })
    await pgPoolOverDatabase(db, true).query("SELECT 1")
    expect(calls[1]).toEqual({ sql: "SELECT 1", params: [] })
  })

  it("refuses a placeholder that has no value", async () => {
    const { db } = recorder()
    await expect(pgPoolOverDatabase(db, true).query("SELECT $2", ["a"])).rejects.toThrow("Placeholder $2 has no value")
  })

  it("turns BEGIN, COMMIT and ROLLBACK of a client into a savepoint inside the operation's transaction", async () => {
    const { calls, db } = recorder()
    const client = await pgPoolOverDatabase(db, true).connect()
    await client.query("BEGIN"); await client.query("UPDATE t SET a=$1", [1]); await client.query(" commit ;")
    const name = /SAVEPOINT (\S+)/.exec(calls[0]!.sql)![1]!
    expect(calls.map((call) => call.sql)).toEqual([`SAVEPOINT ${name}`, "UPDATE t SET a=$1", `RELEASE SAVEPOINT ${name}`])
    calls.length = 0
    await client.query("begin"); await client.query("ROLLBACK")
    expect(calls.map((call) => call.sql)).toEqual([`SAVEPOINT ${name}`, `ROLLBACK TO SAVEPOINT ${name}`, `RELEASE SAVEPOINT ${name}`])
    expect(client.release()).toBeUndefined()
  })

  it("gives every client its own savepoint name and does not mistake a statement that merely contains BEGIN for control", async () => {
    const { calls, db } = recorder()
    const pool = pgPoolOverDatabase(db, true)
    await (await pool.connect()).query("BEGIN"); await (await pool.connect()).query("BEGIN")
    expect(calls[0]!.sql).not.toBe(calls[1]!.sql)
    await (await pool.connect()).query("SELECT 'BEGIN'")
    expect(calls[2]!.sql).toBe("SELECT 'BEGIN'")
  })

  it("issues no transaction control outside a transaction", async () => {
    const { calls, db } = recorder()
    const client = await pgPoolOverDatabase(db, false).connect()
    const control = await client.query("BEGIN")
    expect(control).toEqual({ rows: [], rowCount: null })
    await client.query("SELECT 1"); await client.query("COMMIT"); await client.query("ROLLBACK")
    expect(calls.map((call) => call.sql)).toEqual(["SELECT 1"])
  })
})

describe("bindPgAdminPorts", () => {
  it("declares that it joins the operation's transaction and builds the ports over the persistence's own session", async () => {
    const { calls, db } = recorder()
    const persistence = {} as never
    const session = {} as never
    pgSessions.register(persistence, session)
    pgRawDatabases.register(persistence, { db: db as never, inTransaction: true })
    const binding = bindPgAdminPorts((stores) => stores)
    expect(binding.joinsOperationTransaction).toBe(true)
    const bound = binding.bind(persistence)
    expect(bound.session).toBe(session)
    await (await bound.pool.connect()).query("BEGIN")
    expect(calls).toHaveLength(1)
  })
})
