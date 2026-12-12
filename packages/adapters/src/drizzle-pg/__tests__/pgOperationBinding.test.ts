import { readdirSync, readFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
import { describe, expect, it } from "vitest"
import { ConfigurationError } from "@xonava/core/domain"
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

  it("binds an array of strings as ONE text[] parameter (ANY($n)), quoting what an array literal needs, and refuses other arrays", async () => {
    const { calls, db } = recorder()
    await pgPoolOverDatabase(db, true).query("UPDATE t SET a=$2 WHERE id = ANY($1)", [["x", 'q"u\\ote', "a,b", ""], "z"])
    expect(calls[0]).toEqual({ sql: "UPDATE t SET a=$1 WHERE id = ANY($2::text[])", params: ["z", '{"x","q\\"u\\\\ote","a,b",""}'] })
    await pgPoolOverDatabase(db, true).query("SELECT $1", [[]])
    expect(calls[1]!.params).toEqual(["{}"])
    await expect(pgPoolOverDatabase(db, true).query("SELECT $1", [[1, 2]])).rejects.toThrow("Only arrays of strings")
  })

  it("changes nothing for other callers: no PostgreSQL source other than the workflow store binds an array through a $n placeholder", async () => {
    // The bridge used to expand an array into `($1, $2)`. Anything that relied on that would put the placeholder in an IN list, or pass a JS array as a value;
    // neither exists outside the workflow store, whose `= ANY($n)` is what the text[] binding is for. Scalars, dates, buffers and strings take the same path as before.
    const dir = join(dirname(fileURLToPath(import.meta.url)), "..")
    const sources = readdirSync(dir).filter((name) => name.endsWith(".ts")).map((name) => [name, readFileSync(join(dir, name), "utf8")] as const)
    const holders = sources.filter(([, text]) => /(?:ANY|IN) ?\(\$\d/.test(text.replace(/^\s*(?:\/\/|\*|\/\*).*$/gm, ""))).map(([name]) => name)
    expect(holders).toEqual(["drizzleWorkflowStore.ts"])
    const { calls, db } = recorder()
    const when = new Date("2030-01-01T00:00:00.000Z")
    await pgPoolOverDatabase(db, true).query("SELECT $1, $2, $3, $4, $5", ["s", 3, when, null, JSON.stringify({ a: [1] })])
    expect(calls[0]).toEqual({ sql: "SELECT $1, $2, $3, $4, $5", params: ["s", 3, when, null, '{"a":[1]}'] })
  })

  it("hands timestamptz columns back as Date, as the pg pool does, and leaves every other value alone", async () => {
    const db = { execute: async () => ({ rows: [{ now: "2030-01-02 03:04:05.678+00", label: "2030-01-02", other: "2030-01-02 03:04:05+00", gone: null }], rowCount: 1, fields: [{ name: "now", dataTypeID: 1184 }, { name: "label", dataTypeID: 25 }, { name: "other", dataTypeID: 1114 }, { name: "gone", dataTypeID: 1184 }] }) }
    const { rows } = await pgPoolOverDatabase(db, true).query<{ now: Date; label: string; other: string; gone: null }>("SELECT clock_timestamp() AS now")
    expect(rows[0]!.now).toEqual(new Date("2030-01-02T03:04:05.678Z"))
    expect(rows[0]).toMatchObject({ label: "2030-01-02", other: "2030-01-02 03:04:05+00", gone: null })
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

  it("refuses transaction control outside a transaction, so a write cannot run statement by statement", async () => {
    const { calls, db } = recorder()
    const client = await pgPoolOverDatabase(db, false).connect()
    for (const text of ["BEGIN", "COMMIT", "ROLLBACK"]) await expect(client.query(text)).rejects.toThrow("outside the operation's transaction")
    await expect(client.query("BEGIN")).rejects.toBeInstanceOf(ConfigurationError)
    await client.query("SELECT 1")
    expect(calls.map((call) => call.sql)).toEqual(["SELECT 1"])
  })

  it("maps the plain spellings, in any case and behind comments", async () => {
    const { calls, db } = recorder()
    const client = await pgPoolOverDatabase(db, true).connect()
    const texts = ["BEGIN WORK", "start transaction", "/* x */ -- y\n COMMIT TRANSACTION;", "End", "abort work", "  Rollback  "]
    for (const text of texts) await client.query(text)
    expect(calls.map((call) => call.sql.replace(/xonava_op_\d+/, "N"))).toEqual([
      "SAVEPOINT N", "SAVEPOINT N", "RELEASE SAVEPOINT N", "RELEASE SAVEPOINT N",
      "ROLLBACK TO SAVEPOINT N", "RELEASE SAVEPOINT N", "ROLLBACK TO SAVEPOINT N", "RELEASE SAVEPOINT N",
    ])
  })

  it.each([
    "BEGIN ISOLATION LEVEL SERIALIZABLE", "BEGIN READ ONLY", "START TRANSACTION ISOLATION LEVEL REPEATABLE READ", "COMMIT AND CHAIN", "COMMIT PREPARED 'x'",
    "ROLLBACK TO SAVEPOINT a", "ROLLBACK TO a", "SAVEPOINT a", "RELEASE SAVEPOINT a", "RELEASE a", "SET TRANSACTION ISOLATION LEVEL SERIALIZABLE",
    "set local transaction read only", "SET SESSION CHARACTERISTICS AS TRANSACTION READ ONLY", "PREPARE TRANSACTION 'x'", "ABORT AND CHAIN",
    "/* c */ begin isolation level serializable", "-- c\nSAVEPOINT a", "UPDATE t SET a = 1; COMMIT", "SELECT 1;\n  /* c */ ROLLBACK",
  ])("refuses the transaction-control statement %j rather than running it raw", async (text) => {
    const { calls, db } = recorder()
    const pool = pgPoolOverDatabase(db, true)
    await expect((await pool.connect()).query(text)).rejects.toBeInstanceOf(ConfigurationError)
    await expect(pool.query(text)).rejects.toBeInstanceOf(ConfigurationError)
    expect(calls).toEqual([])
  })

  it("does not take a statement that only mentions a control word for control", async () => {
    const { calls, db } = recorder()
    const pool = pgPoolOverDatabase(db, true)
    for (const text of ["SELECT 'commit'", "UPDATE begin_log SET a = 1", "DO $$ BEGIN PERFORM 1; END $$", "SELECT * FROM t -- COMMIT", "SELECT release_lock FROM t"]) await pool.query(text)
    expect(calls).toHaveLength(5)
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
