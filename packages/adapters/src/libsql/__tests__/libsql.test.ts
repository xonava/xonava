import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { createClient, type Client, type IntMode } from "@libsql/client"
import { drizzle } from "drizzle-orm/d1"
import { integer, sqliteTable, text } from "drizzle-orm/sqlite-core"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { ConfigurationError, PersistenceError, ValidationError } from "@xonava/core/domain"
import { classifyPersistenceFailure, isUniqueViolation, normalizeDrizzleError } from "../../drizzle-shared/errors"
import { createD1SchemaMigrator } from "../../migrate"
import { createLibsqlDatabase, type LibsqlClient, type LibsqlDatabase, type LibsqlResultSet } from "../index"

let directory: string
let client: Client
let db: LibsqlDatabase
const open: Client[] = []
const connect = (intMode?: IntMode): Client => {
  const opened = createClient({ url: `file:${join(directory, "test.db")}`, ...(intMode === undefined ? {} : { intMode }) })
  open.push(opened)
  return opened
}
beforeEach(async () => {
  directory = mkdtempSync(join(tmpdir(), "xonava-libsql-"))
  client = connect()
  db = createLibsqlDatabase(client)
  await client.executeMultiple("CREATE TABLE p (id INTEGER PRIMARY KEY, u TEXT UNIQUE NOT NULL, k INTEGER CHECK (k < 10)); CREATE TABLE c (p INTEGER REFERENCES p (id)); CREATE TABLE v (x)")
})
afterEach(() => {
  for (const opened of open.splice(0)) opened.close()
  rmSync(directory, { recursive: true, force: true })
})
const count = async (table: string): Promise<unknown> => db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).first("n")
const failure = (work: Promise<unknown>): Promise<unknown> => work.then(() => { throw new Error("expected a failure") }, (error: unknown) => error)

describe("results", () => {
  it("reports changed rows and the last rowid of a write", async () => {
    const inserted = await db.prepare("INSERT INTO p VALUES (?, ?, ?), (?, ?, ?)").bind(1, "a", 1, 2, "b", 1).run()
    expect(inserted).toEqual({ success: true, results: [], meta: { changes: 2, last_row_id: 2 } })
    expect((await db.prepare("UPDATE p SET k = 2 WHERE id = 99").run()).meta.changes).toBe(0)
    expect((await db.prepare("DELETE FROM p").run()).meta.changes).toBe(2)
  })

  it("counts the rows of a write with RETURNING, which the local client reports as 0", async () => {
    const inserted = await db.prepare("INSERT INTO p VALUES (1, 'a', 1), (2, 'b', 1) RETURNING id").all()
    expect(inserted.results).toEqual([{ id: 1 }, { id: 2 }])
    expect(inserted.meta).toEqual({ changes: 2, last_row_id: undefined })
    expect((await db.prepare("UPDATE p SET k = 2 WHERE id = 99 RETURNING id").all()).meta.changes).toBe(0)
    expect((await db.prepare("WITH n AS (SELECT 1 AS id) UPDATE p SET k = 3 WHERE id IN (SELECT id FROM n) RETURNING id").all()).meta.changes).toBe(1)
    expect((await db.prepare("SELECT id FROM p").all()).meta.changes).toBe(0)
  })

  it("answers first() and raw() as D1 does", async () => {
    await db.prepare("INSERT INTO p VALUES (1, 'a', 5)").run()
    expect(await db.prepare("SELECT id, u FROM p").first()).toEqual({ id: 1, u: "a" })
    expect(await db.prepare("SELECT id, u FROM p").first("u")).toBe("a")
    expect(await db.prepare("SELECT id FROM p WHERE id = 9").first()).toBeNull()
    expect(await db.prepare("SELECT id FROM p WHERE id = 9").first("id")).toBeNull()
    expect(await failure(db.prepare("SELECT id FROM p").first("toString"))).toBeInstanceOf(ConfigurationError)
    expect(await db.prepare("SELECT id, u FROM p").raw()).toEqual([[1, "a"]])
    expect(await db.prepare("SELECT id, u FROM p").raw({ columnNames: true })).toEqual([["id", "u"], [1, "a"]])
  })

  it("keeps every column in raw() and the last of a repeated name in all()", async () => {
    await db.prepare("INSERT INTO p VALUES (1, 'a', 5)").run()
    const statement = db.prepare("SELECT id, k AS id, u AS id FROM p")
    expect(await statement.raw()).toEqual([[1, 5, "a"]])
    expect((await statement.all()).results).toEqual([{ id: "a" }])
  })

  it("returns a column named __proto__ as a value", async () => {
    const row = await db.prepare("SELECT 'x' AS \"__proto__\"").first() as object
    expect(Object.getOwnPropertyNames(row)).toEqual(["__proto__"])
    expect(Object.getPrototypeOf(row)).toBe(Object.prototype)
  })
})

describe("values", () => {
  it("stores and returns null, text, numbers and booleans", async () => {
    const row = await db.prepare("SELECT ? AS a, ? AS b, ? AS c, ? AS d, ? AS e, typeof(?) AS t").bind(null, "é😀", 1.5, true, false, true).first()
    expect(row).toEqual({ a: null, b: "é😀", c: 1.5, d: 1, e: 0, t: "real" })
  })

  it("binds bytes as a blob, copied at bind, and returns them as D1 does", async () => {
    const source = new Uint8Array([9, 1, 2, 9])
    const statement = db.prepare("SELECT ? AS a, ? AS b, typeof(?) AS t").bind(source.subarray(1, 3), source.buffer, source)
    source.fill(0)
    expect(await statement.first()).toEqual({ a: [1, 2], b: [9, 1, 2, 9], t: "blob" })
    expect(await db.prepare("SELECT x'0102' AS a").raw()).toEqual([[[1, 2]]])
  })

  it.each([
    ["undefined", undefined, "undefined"], ["a bigint", 5n, "bigint"], ["a Date", new Date(0), "Date"], ["an object", {}, "object"],
    ["an array", [1], "object"], ["NaN", Number.NaN, "NaN"], ["Infinity", Infinity, "Infinity"], ["-Infinity", -Infinity, "-Infinity"],
  ])("refuses to bind %s", (_, value, named) => {
    const bind = (): unknown => db.prepare("SELECT ?, ?").bind(1, value)
    expect(bind).toThrow(ValidationError)
    expect(bind).toThrow(`Parameter 2`)
    expect(bind).toThrow(named)
    expect(bind).toThrow("Fix:")
  })

  it.each([["none", "SELECT ? AS a", [], 1], ["too few", "SELECT ? AS a, ? AS b", [1], 2], ["too many", "SELECT ? AS a", [1, 2], 1], ["a gap in numbered ones", "SELECT ?3 AS a, ?1 AS b", [1], 3], ["? after ?2", "SELECT ?2 AS a, ? AS b", [1, 2], 3]])(
    "refuses a wrong number of values: %s", async (_, sql, values, needed) => {
      const error = await failure(db.prepare(sql).bind(...values).all())
      expect(error).toBeInstanceOf(ValidationError)
      expect((error as Error).message).toContain(`needs ${needed} values and ${values.length} were bound`)
    })

  it("counts a repeated numbered parameter once, and none inside text or a comment", async () => {
    expect(await db.prepare("SELECT ?1 AS a, ?1 AS b, '?' AS c /* ? */ -- ?").bind(7).first()).toEqual({ a: 7, b: 7, c: "?" })
  })

  it("does not return an integer above 2^53 rounded, and does not commit the write that would", async () => {
    await client.execute("INSERT INTO v VALUES (9007199254740993)")
    const error = await failure(db.prepare("SELECT x FROM v").all())
    expect(error).toBeInstanceOf(PersistenceError)
    expect((error as Error).message).toMatch(/2\^53.*Fix:/)
    expect(await db.prepare("SELECT CAST(x AS TEXT) AS x FROM v").first("x")).toBe("9007199254740993")
    expect(await failure(db.prepare("INSERT INTO v VALUES (9007199254740995) RETURNING x").all())).toBeInstanceOf(PersistenceError)
    expect(await count("v")).toBe(1)
  })

  it("does not fail a committed insert for a large rowid, only the read of that rowid", async () => {
    const { meta } = await db.prepare("INSERT INTO p VALUES (9007199254740993, 'a', 1)").run()
    expect(meta.changes).toBe(1)
    expect(() => meta.last_row_id).toThrow(PersistenceError)
  })

  it("refuses to write text with U+0000, which would come back cut short, and still compares with it", async () => {
    const error = await failure(db.prepare("INSERT INTO v VALUES (?)").bind("a\u0000b").run())
    expect(error).toBeInstanceOf(ValidationError)
    expect((error as Error).message).toContain("U+0000")
    expect(await failure(db.batch([db.prepare("DELETE FROM v"), db.prepare("INSERT INTO v VALUES (?)").bind("a\u0000b")]))).toBeInstanceOf(ValidationError)
    expect(await db.prepare("SELECT 'a' = ? AS same").bind("a\u0000b").first("same")).toBe(0)
  })
})

describe("batch", () => {
  it("returns results in order", async () => {
    const results = await db.batch([db.prepare("INSERT INTO p VALUES (?, ?, ?)").bind(1, "a", 1), db.prepare("SELECT u FROM p"), db.prepare("UPDATE p SET k = 2 RETURNING k")])
    expect(results.map((result) => [result.results, result.meta.changes])).toEqual([[[], 1], [[{ u: "a" }], 0], [[{ k: 2 }], 1]])
  })

  it("rolls every statement back when one fails", async () => {
    const error = await failure(db.batch([db.prepare("INSERT INTO p VALUES (1, 'a', 1)"), db.prepare("INSERT INTO c VALUES (77)")]))
    expect(normalizeDrizzleError(error, "d1").message).toBe("Referenced record not found")
    expect(await count("p")).toBe(0)
  })

  it("refuses an empty batch, a foreign statement and a batch with a wrong number of values, before anything runs", async () => {
    expect(await failure(db.batch([]))).toBeInstanceOf(ConfigurationError)
    const other = createLibsqlDatabase(client)
    const insert = db.prepare("INSERT INTO p VALUES (1, 'a', 1)")
    for (const foreign of [other.prepare("SELECT 1"), { ...insert }, JSON.parse(JSON.stringify(insert)) as never]) {
      expect(await failure(db.batch([insert, foreign]))).toBeInstanceOf(ConfigurationError)
    }
    expect(await failure(db.batch([insert, db.prepare("SELECT ?")]))).toBeInstanceOf(ValidationError)
    expect(await count("p")).toBe(0)
  })

  it("refuses a client that answers with another number of results", async () => {
    const short: LibsqlClient = { protocol: "file", execute: (statement) => client.execute(statement), sync: () => client.sync(), reconnect: () => client.reconnect(), batch: async () => [] }
    expect(await failure(createLibsqlDatabase(short).batch([createLibsqlDatabase(short).prepare("SELECT 1")]))).toBeInstanceOf(ConfigurationError)
    const wrapped = createLibsqlDatabase(short)
    expect((await failure(wrapped.batch([wrapped.prepare("SELECT 1")])) as Error).message).toContain("one result for each statement")
  })
})

describe("errors keep their class", () => {
  it.each([
    ["INSERT INTO p VALUES (2, 'a', 1)", "unique_violation", "A record with this value already exists"],
    ["INSERT INTO p VALUES (1, 'b', 1)", "unique_violation", "A record with this value already exists"],
    ["INSERT INTO p VALUES (3, NULL, 1)", "unknown", "A required field is missing"],
    ["INSERT INTO p VALUES (3, 'c', 100)", "unknown", "A validation check failed"],
    ["INSERT INTO c VALUES (77)", "unknown", "Referenced record not found"],
  ])("%s", async (sql, classification, message) => {
    await db.prepare("INSERT INTO p VALUES (1, 'a', 1)").run()
    for (const error of [await failure(db.prepare(sql).run()), await failure(db.batch([db.prepare(sql)]))]) {
      expect(classifyPersistenceFailure(error, "d1")).toBe(classification)
      expect(normalizeDrizzleError(error, "d1").message).toBe(message)
      expect(isUniqueViolation(error, "d1")).toBe(classification === "unique_violation")
    }
  })

  it("a database locked by another connection is a lock timeout, and the next writes commit once the lock is gone", async () => {
    const holder = await connect().transaction("write")
    try {
      const failures = await Promise.all([1, 2, 3].map((id) => failure(db.prepare("INSERT INTO p VALUES (?, ?, 1)").bind(id, `u${id}`).run())))
      for (const error of failures) expect(classifyPersistenceFailure(error, "d1")).toBe("lock_timeout")
      expect(await count("p"), "reads go on").toBe(0)
    } finally {
      await holder.rollback()
    }
    await Promise.all([1, 2, 3].map((id) => db.prepare("INSERT INTO p VALUES (?, ?, 1)").bind(id, `u${id}`).run()))
    expect(await count("p")).toBe(3)
  })

  it("opens the connections again only after a lock failure, and never for an in-memory database", async () => {
    const reconnects = async (url: string, code: string): Promise<number> => {
      const real = createClient({ url })
      open.push(real)
      const reconnect = vi.fn()
      const failing: LibsqlClient = { protocol: "file", sync: () => real.sync(), reconnect, execute: (statement) => real.execute(statement), batch: async () => { throw Object.assign(new Error("failed"), { code }) } }
      expect(await failure(createLibsqlDatabase(failing).prepare("DELETE FROM p").run())).toMatchObject({ code })
      return reconnect.mock.calls.length
    }
    const file = `file:${join(directory, "test.db")}`
    expect(await reconnects(file, "SQLITE_BUSY")).toBe(1)
    expect(await reconnects(file, "SQLITE_LOCKED")).toBe(1)
    expect(await reconnects(file, "SQLITE_CONSTRAINT")).toBe(0)
    expect(await reconnects("file::memory:", "SQLITE_LOCKED")).toBe(0)
  })
})

describe("refused statements", () => {
  it.each([
    ["", "empty"], ["  -- nothing", "empty"], ["(SELECT 1)", "empty"],
    ["BEGIN", "BEGIN"], ["begin immediate", "BEGIN"], ["COMMIT", "COMMIT"], ["END", "END"], ["ROLLBACK", "ROLLBACK"], ["SAVEPOINT a", "SAVEPOINT"], ["RELEASE a", "RELEASE"],
    ["ATTACH 'x.db' AS x", "ATTACH"], ["DETACH x", "DETACH"],
    ["SELECT 1; SELECT 2", "more than one"], ["DELETE FROM p; DELETE FROM c;", "more than one"], ["CREATE TABLE a (b); DROP TABLE p", "more than one"], ["CREATE TEMP TABLE a (b); DROP TABLE p", "more than one"], ["CREATE TRIGGER t AFTER INSERT ON p BEGIN DELETE FROM c; END; DROP TABLE p", "more than one"],
    ["PRAGMA foreign_keys = OFF", "PRAGMA"], ["PRAGMA foreign_keys(0)", "PRAGMA"], ["PRAGMA journal_mode", "PRAGMA"], ["PRAGMA table_info = p", "PRAGMA"], ["PRAGMA", "PRAGMA"],
    ["SELECT :a", "Named"], ["SELECT @a", "Named"], ["SELECT $a", "Named"],
    ["SELECT 'open", "unterminated"],
  ])("%s", async (sql, named) => {
    for (const work of [db.prepare(sql).all(), db.batch([db.prepare("INSERT INTO p VALUES (1, 'a', 1)"), db.prepare(sql)])]) {
      const error = await failure(work) as Error
      expect(error).toBeInstanceOf(ConfigurationError)
      expect(error.message).toContain(named)
      expect(error.message).toContain("Fix:")
    }
    expect(await count("p")).toBe(0)
  })

  it("runs a trailing semicolon, the catalog pragmas and a trigger with several statements", async () => {
    expect(await db.prepare("SELECT 1 AS a;;").first("a")).toBe(1)
    expect((await db.prepare("PRAGMA table_info(p)").all()).results).toHaveLength(3)
    for (const kind of ["", "TEMP ", "TEMPORARY "]) await db.prepare(`CREATE ${kind}TRIGGER t${kind.length} AFTER INSERT ON p BEGIN INSERT INTO v VALUES (1); INSERT INTO v VALUES (2); END`).run()
    await db.prepare("INSERT INTO p VALUES (1, 'a', 1)").run()
    expect(await count("v")).toBeGreaterThanOrEqual(2)
  })

  it("exec, withSession and dump name what to use instead", async () => {
    expect(await failure(db.exec("SELECT 1"))).toMatchObject({ message: expect.stringMatching(/exec.*Fix:.*executeMultiple/) as string })
    expect(await failure(db.dump())).toMatchObject({ message: expect.stringMatching(/dump.*Fix:/) as string })
    expect(() => db.withSession("first-primary")).toThrow(/withSession.*Fix:/)
    expect(() => db.withSession()).toThrow(ConfigurationError)
  })

  it("refuses to write after an EXPLAIN on a local client, and still reads", async () => {
    expect((await db.prepare("EXPLAIN QUERY PLAN UPDATE p SET k = 1").all()).results.length).toBeGreaterThan(0)
    expect(await count("p")).toBe(0)
    const error = await failure(db.batch([db.prepare("SELECT 1"), db.prepare("DELETE FROM p")]))
    expect(error).toBeInstanceOf(ConfigurationError)
    expect((error as Error).message).toMatch(/EXPLAIN.*Fix:/)
  })
})

/** A client that records the calls and answers from the real local one, under another protocol. */
function scripted(overrides: Partial<LibsqlClient> = {}): { client: LibsqlClient; calls: string[] } {
  const calls: string[] = []
  return {
    calls,
    client: {
      protocol: "http",
      execute: (statement) => { calls.push(`execute ${statement.sql}`); return client.execute(statement) },
      batch: (statements, mode) => { calls.push(`batch ${mode} ${statements.map((statement) => statement.sql).join(" | ")}`); return client.batch(statements, mode) },
      sync: async () => { calls.push("sync") },
      reconnect: () => { calls.push("reconnect") },
      ...overrides,
    },
  }
}
const CHECK = "execute SELECT foreign_keys, 1 AS one FROM pragma_foreign_keys"

describe("where a statement runs", () => {
  it("sends every statement of a remote client in a write transaction, so a read cannot come from a replica", async () => {
    const { client: remote, calls } = scripted()
    const database = createLibsqlDatabase(remote)
    await database.prepare("SELECT 1").all()
    await database.prepare("SELECT 2").raw()
    await database.prepare("DELETE FROM p").run()
    expect(calls).toEqual([CHECK, "batch write SELECT 1", "batch write SELECT 2", "batch write DELETE FROM p"])
  })

  it("runs only the reads of a declared single node outside a transaction", async () => {
    const { client: remote, calls } = scripted()
    const database = createLibsqlDatabase(remote, { singleNode: true })
    for (const sql of ["SELECT 1", "VALUES (1)", "PRAGMA table_list", "EXPLAIN SELECT 1", "WITH a AS (SELECT replace('a', 'a', 'b') AS x) SELECT x FROM a"]) await database.prepare(sql).all()
    expect(calls.splice(0).every((call) => call.startsWith("execute "))).toBe(true)
    for (const sql of ["WITH a AS (SELECT 1 AS id) INSERT INTO v SELECT id FROM a", "with a as (select 1 as id) delete from v where x in (select id from a)", "REPLACE INTO v VALUES (1)", "CREATE TABLE z (a)"]) await database.prepare(sql).run()
    expect(calls.every((call) => call.startsWith("batch write "))).toBe(true)
    expect(calls).toHaveLength(4)
  })

  it("takes the row count of a server that reports one", async () => {
    const batch: LibsqlClient["batch"] = async () => [{ columns: ["id"], rows: [[1]], rowsAffected: 7 }]
    expect((await createLibsqlDatabase(scripted({ batch }).client).prepare("DELETE FROM p RETURNING id").all()).meta.changes).toBe(7)
  })

  it("does not open a remote client again after a lock failure", async () => {
    const { client: remote, calls } = scripted({ batch: async () => { throw Object.assign(new Error("locked"), { code: "SQLITE_BUSY" }) } })
    expect(await failure(createLibsqlDatabase(remote).prepare("DELETE FROM p").run())).toMatchObject({ code: "SQLITE_BUSY" })
    expect(calls).toEqual([CHECK])
  })

  it("sends one call at a time to a local client, across databases on it and after a failure", async () => {
    let running = 0
    const batch = async (): Promise<LibsqlResultSet[]> => {
      running += 1
      expect(running).toBe(1)
      await new Promise((resolve) => setTimeout(resolve, 5))
      running -= 1
      throw new Error("failed")
    }
    const local = scripted({ protocol: "file", sync: () => client.sync(), batch }).client
    const results = await Promise.all([createLibsqlDatabase(local), createLibsqlDatabase(local)].flatMap((database) => [1, 2].map(() => failure(database.prepare("DELETE FROM p").run()))))
    expect(results.map((error) => (error as Error).message)).toEqual(["failed", "failed", "failed", "failed"])
  })

  it("a loop of local calls lets timers run", async () => {
    let fired = false
    setTimeout(() => { fired = true }, 0)
    let calls = 0
    while (!fired && calls < 10_000) { await db.prepare("SELECT 1").all(); calls += 1 }
    expect(fired).toBe(true)
  })

  it("does not take a truthy value for the declaration", async () => {
    const { client: remote, calls } = scripted()
    await createLibsqlDatabase(remote, { singleNode: "false" as never }).prepare("SELECT 1").all()
    expect(calls[1]).toBe("batch write SELECT 1")
  })
})

describe("the check of the client", () => {
  it("runs once, also for statements sent together", async () => {
    const { client: remote, calls } = scripted()
    const database = createLibsqlDatabase(remote)
    await Promise.all([database.prepare("SELECT 1").all(), database.prepare("SELECT 2").all()])
    expect(calls.filter((call) => call === CHECK)).toHaveLength(1)
  })

  it("is repeated after a failure to reach the database", async () => {
    const execute = vi.fn<LibsqlClient["execute"]>().mockRejectedValueOnce(new Error("connection refused")).mockImplementation((statement) => client.execute(statement))
    const database = createLibsqlDatabase(scripted({ execute }).client)
    await expect(database.prepare("SELECT 1 AS a").first("a")).rejects.toThrow("connection refused")
    expect(await database.prepare("SELECT 1 AS a").first("a")).toBe(1)
  })

  it("refuses an embedded replica, whether or not its primary answers", async () => {
    for (const sync of [async () => ({ frames_synced: 0, frame_no: 1 }), async () => { throw new Error("sync error: connection refused") }, async () => { throw "SyncNotSupported" as unknown as Error }]) {
      const { client: replica, calls } = scripted({ protocol: "file", sync })
      const error = await failure(createLibsqlDatabase(replica).prepare("SELECT 1").all())
      expect(error).toBeInstanceOf(ConfigurationError)
      expect((error as Error).message).toMatch(/embedded replica.*Fix:/)
      expect(calls).toEqual([])
    }
  })

  it.each(["bigint", "string"] as const)("refuses intMode %s", async (intMode) => {
    const error = await failure(createLibsqlDatabase(connect(intMode)).prepare("SELECT 1").all())
    expect(error).toBeInstanceOf(ConfigurationError)
    expect((error as Error).message).toMatch(/Fix:.*intMode/)
  })

  it("refuses a connection that does not enforce foreign keys, or does not say", async () => {
    const answer = (rows: LibsqlResultSet["rows"]) => scripted({ execute: async () => ({ columns: ["foreign_keys", "one"], rows, rowsAffected: 0 }) }).client
    expect((await failure(createLibsqlDatabase(answer([[0, 1]])).prepare("SELECT 1").all()) as Error).message).toMatch(/Foreign keys.*Fix:/)
    expect(await failure(createLibsqlDatabase(answer([])).prepare("SELECT 1").all())).toBeInstanceOf(ConfigurationError)
  })

  it.each([undefined, null, {}, { protocol: "file" }])("refuses something that is not a client: %s", (value) => {
    expect(() => createLibsqlDatabase(value as never)).toThrow(ConfigurationError)
  })

  it.each(["protocol", "execute", "batch", "sync", "reconnect"])("refuses a client without %s", (member) => {
    expect(() => createLibsqlDatabase({ ...scripted().client, [member]: undefined } as never)).toThrow(/createClient/)
  })
})

describe("with the framework's own pieces", () => {
  it("Drizzle's D1 driver reads, writes and batches through it", async () => {
    const p = sqliteTable("p", { id: integer("id").primaryKey(), u: text("u").notNull(), k: integer("k") })
    const orm = drizzle(db)
    expect(await orm.insert(p).values({ id: 1, u: "a", k: 1 }).returning()).toEqual([{ id: 1, u: "a", k: 1 }])
    const [updated, rows] = await orm.batch([orm.update(p).set({ k: 2 }).where(undefined), orm.select().from(p)])
    expect((updated as { meta: { changes: number } }).meta.changes).toBe(1)
    expect(rows).toEqual([{ id: 1, u: "a", k: 2 }])
    await expect(orm.transaction(async () => undefined)).rejects.toThrow()
  })

  it("the D1 schema migrator applies every shipped migration, and finds nothing to do the second time", async () => {
    const migrator = createD1SchemaMigrator({ database: db })
    const first = await migrator.apply()
    expect(JSON.stringify(first)).toContain("base/0001_baseline")
    expect(await count("xonava_schema_version")).toBeGreaterThan(10)
    const before = await count("xonava_schema_version")
    await createD1SchemaMigrator({ database: db }).apply()
    expect(await count("xonava_schema_version")).toBe(before)
  })
})
