import { afterEach, describe, expect, it } from "vitest"
import { getTableConfig as pgConfig, type PgTable } from "drizzle-orm/pg-core"
import { getTableConfig as mysqlConfig, type MySqlTable } from "drizzle-orm/mysql-core"
import type { AdminSchemaPorts } from "@xonava/core/admin"
import { createFakeD1, type FakeD1 } from "../../__tests__/support/fakeD1"
import { D1_FRAMEWORK_MIGRATIONS } from "../../drizzle-d1/schema/frameworkSchema"
import { createMySqlFrameworkSchema, MYSQL_FRAMEWORK_MIGRATIONS } from "../../drizzle-mysql/schema/frameworkSchema"
import { createPgFrameworkSchema, PG_FRAMEWORK_MIGRATIONS } from "../../drizzle-pg/schema/frameworkSchema"
import { FRAMEWORK_DOMAINS, LEGACY_CHAINS, type FrameworkDatabase, type FrameworkDomain } from "../../drizzle-shared/frameworkDomains"
import { createD1SchemaMigrator, D1_APPLY_LOCK_TABLE, type D1MigrationDatabase, type D1MigrationStatement } from "../d1"
import { frameworkIndexNames } from "../frameworkIndexes"
import { createMySqlSchemaMigrator, MYSQL_LOCK_NAME_SQL } from "../mysql"
import { createPgSchemaMigrator, pgSchemaLockKey } from "../pg"

/**
 * What the three drivers read and write, against a database that already holds tables. PostgreSQL and MySQL are models that answer
 * only the catalog query of the right schema and keep records and locks; D1 is a real SQLite database.
 */
interface Database {
  migrator(domains?: readonly FrameworkDomain[]): AdminSchemaPorts
  recorded(): string[]
  dropIndex(name: string): void
  dropColumn(table: string, column: string): void
  locked(): boolean
}
interface Column { table: string; name: string; type: string; notNull: boolean; primary: boolean }

const modelColumns = (tables: readonly { name: string; columns: readonly { name: string; getSQLType(): string; notNull: boolean; primary: boolean }[]; primaryKeys: readonly { columns: readonly { name: string }[] }[] }[]): Column[] =>
  tables.flatMap((table) => table.columns.map((column) => ({ table: table.name, name: column.name, type: column.getSQLType(), notNull: column.notNull, primary: column.primary || table.primaryKeys.some((key) => key.columns.some((part) => part.name === column.name)) })))

function openPg(records: readonly string[]): Database {
  const schema = "app"
  const recorded = new Set(records)
  const locks = new Set<unknown>()
  const indexes = new Set(frameworkIndexNames("postgres").keys())
  let columns = modelColumns(Object.values(createPgFrameworkSchema({ schema })).map((table) => pgConfig(table as PgTable)) as never)
  const answer = (text: string, values: readonly unknown[] = []): unknown[] => {
    if (text.includes("pg_try_advisory_lock")) { if (locks.has(values[0])) return [{ locked: false }]; locks.add(values[0]); return [{ locked: true }] }
    if (text.includes("pg_advisory_unlock")) { locks.delete(values[0]); return [] }
    if (text.startsWith("INSERT INTO \"app\".\"xonava_schema_version\"")) { for (const id of values[0] as string[]) recorded.add(id); return [] }
    if (!values.includes(schema)) return text.startsWith("SELECT migration_id FROM \"app\"") ? [...recorded].map((migration_id) => ({ migration_id })) : []
    if (text.includes("to_regclass")) return [{ present: true }]
    if (text.includes("FROM pg_indexes")) return [...indexes].map((name) => ({ name }))
    if (text.includes("FROM pg_attribute")) return columns.map((column) => ({ table_name: column.table, column_name: column.name, type: column.type, not_null: column.notNull, primary_key: column.primary }))
    if (text.includes("FROM pg_class")) return [...new Set(columns.map((column) => column.table))].filter((name) => (values[1] as string[]).includes(name)).map((name) => ({ name }))
    return []
  }
  const pool = { connect: async () => ({ query: async (text: string, values?: unknown[]) => ({ rows: answer(text, values) }), release: () => undefined }) }
  return {
    migrator: (domains) => createPgSchemaMigrator({ pool, schema, ...(domains === undefined ? {} : { domains }) }),
    recorded: () => [...recorded].sort(), dropIndex: (name) => { indexes.delete(name) },
    dropColumn: (table, name) => { columns = columns.filter((column) => column.table !== table || column.name !== name) },
    locked: () => locks.size > 0,
  }
}

function openMySql(records: readonly string[]): Database {
  const recorded = new Set(records)
  const indexes = new Set(frameworkIndexNames("mysql").keys())
  let columns = modelColumns(Object.values(createMySqlFrameworkSchema()).map((table) => mysqlConfig(table as MySqlTable)) as never)
  let locked = false
  const answer = (sql: string, values: readonly unknown[] = []): unknown[] => {
    if (sql.includes(`GET_LOCK(${MYSQL_LOCK_NAME_SQL}`)) { if (locked) return [{ locked: 0 }]; locked = true; return [{ locked: 1 }] }
    if (sql.includes(`RELEASE_LOCK(${MYSQL_LOCK_NAME_SQL}`)) { locked = false; return [] }
    if (sql.startsWith("INSERT IGNORE INTO `xonava_schema_version`")) { for (const [id] of values[0] as string[][]) recorded.add(id!); return [] }
    if (sql.startsWith("SELECT migration_id")) return [...recorded].map((migration_id) => ({ migration_id }))
    if (sql.includes("information_schema.STATISTICS")) return [...indexes].map((name) => ({ name }))
    if (sql.includes("information_schema.COLUMNS")) return columns.map((column) => ({ table_name: column.table, column_name: column.name, column_type: column.type, is_nullable: column.notNull ? "NO" : "YES", column_key: column.primary ? "PRI" : "" }))
    if (sql.includes("information_schema.TABLES") && values.includes("xonava_schema_version")) return [{ present: 1 }]
    if (sql.includes("information_schema.TABLES")) return [...new Set(columns.map((column) => column.table))].filter((name) => (values[0] as string[]).includes(name)).map((name) => ({ name }))
    return []
  }
  const pool = { getConnection: async () => ({ query: async (sql: string, values?: unknown[]) => [answer(sql, values)], release: () => undefined, destroy: () => undefined }) }
  return {
    migrator: (domains) => createMySqlSchemaMigrator({ pool: pool as never, ...(domains === undefined ? {} : { domains }) }),
    recorded: () => [...recorded].sort(), dropIndex: (name) => { indexes.delete(name) },
    dropColumn: (table, name) => { columns = columns.filter((column) => column.table !== table || column.name !== name) },
    locked: () => locked,
  }
}

const opened: FakeD1[] = []
afterEach(() => { for (const d1 of opened.splice(0)) d1.close() })
async function openD1(records: readonly string[]): Promise<Database> {
  const d1 = createFakeD1()
  opened.push(d1)
  const database = d1 as unknown as D1MigrationDatabase
  await createD1SchemaMigrator({ database }).apply()
  d1.sqlite.exec("DELETE FROM xonava_schema_version")
  for (const id of records) d1.sqlite.prepare("INSERT INTO xonava_schema_version (migration_id, applied_at_ms) VALUES (?, 1)").run(id)
  const all = (sql: string) => d1.sqlite.prepare(sql).all() as Record<string, unknown>[]
  return {
    migrator: (domains) => createD1SchemaMigrator({ database, ...(domains === undefined ? {} : { domains }) }),
    recorded: () => all("SELECT migration_id FROM xonava_schema_version").map((row) => String(row.migration_id)).sort(),
    dropIndex: (name) => { d1.sqlite.exec(`DROP INDEX ${name}`) },
    dropColumn: (table, column) => { d1.sqlite.exec(`ALTER TABLE ${table} DROP COLUMN ${column}`) },
    locked: () => all(`SELECT owner FROM ${D1_APPLY_LOCK_TABLE}`).length > 0,
  }
}

const DIALECTS = [
  { dialect: "postgres", open: openPg, shipped: PG_FRAMEWORK_MIGRATIONS },
  { dialect: "mysql", open: openMySql, shipped: MYSQL_FRAMEWORK_MIGRATIONS },
  { dialect: "d1", open: openD1, shipped: D1_FRAMEWORK_MIGRATIONS },
] as const satisfies readonly { dialect: FrameworkDatabase; open: (records: readonly string[]) => Database | Promise<Database>; shipped: readonly string[] }[]

describe.each(DIALECTS)("the $dialect driver on a database that holds tables", ({ dialect, open, shipped }) => {
  const chain = [...LEGACY_CHAINS[dialect].release, LEGACY_CHAINS[dialect].quotas]

  it("adopts the old chain: checks its tables, then records every domain and file next to the old records", async () => {
    const database = await open(chain)
    expect(await database.migrator().status()).toMatchObject({ state: "adoptable", canApply: true, pending: [] })
    expect(database.recorded()).toEqual([...chain].sort())
    expect(await database.migrator().apply()).toEqual({ applied: true, state: "current", migrations: [], remaining: [], adopted: FRAMEWORK_DOMAINS })
    expect(database.recorded()).toEqual([...chain, ...FRAMEWORK_DOMAINS, ...shipped].sort())
    expect(database.locked()).toBe(false)
    expect(await database.migrator().status()).toMatchObject({ state: "current", columns: { ok: true } })
  })

  it("names a missing index, and records nothing", async () => {
    const database = await open(chain)
    database.dropIndex("jobs_tenant_claim_idx")
    expect(await database.migrator().status()).toMatchObject({ state: "outdated", canApply: false, reason: expect.stringContaining("missing indexes: jobs_tenant_claim_idx") })
    expect(await database.migrator().apply()).toMatchObject({ applied: false, reason: "SCHEMA_OUTDATED", migrations: [] })
    expect(database.recorded()).toEqual([...chain].sort())
    expect(database.locked()).toBe(false)
  })

  it("names a missing column, and records nothing", async () => {
    const database = await open(chain)
    database.dropColumn("jobs", "trace_context")
    expect(await database.migrator().apply()).toMatchObject({ applied: false, reason: "SCHEMA_OUTDATED", explanation: expect.stringContaining("trace_context") })
    expect(database.recorded()).toEqual([...chain].sort())
  })

  it("checks the columns of the selected domains only", async () => {
    const database = await open([...FRAMEWORK_DOMAINS, ...shipped])
    database.dropColumn("jobs", "trace_context")
    expect((await database.migrator(["cache"]).status()).columns).toEqual({ ok: true })
    expect((await database.migrator(["jobs"]).status()).columns).toMatchObject({ ok: false, problem: expect.stringContaining("trace_context") })
  })

  it("sees tables of a selected domain that nothing records, by name, and leaves the others alone", async () => {
    const database = await open(["base", "base/0001_baseline"])
    const result = await database.migrator(["sequences"]).apply()
    expect(result).toMatchObject({ applied: false, reason: "SCHEMA_TABLES_EXIST" })
    expect(result.explanation).toMatch(/_?sequences\b/)
    expect(result.explanation).not.toContain("undefined")
    expect(result.explanation).not.toMatch(/\bschedules\b/)
    expect(database.recorded()).toEqual(["base", "base/0001_baseline"])
    expect(await database.migrator(["base"]).apply()).toEqual({ applied: true, state: "current", migrations: [], remaining: [] })
  })
})

describe("the PostgreSQL connection and its lock", () => {
  const connect = (query: (text: string) => Promise<{ rows: unknown[] }>, released: unknown[]) => ({ connect: async () => ({ query, release: (error?: unknown) => { released.push(error) } }) })

  it("treats a lock query without an answer as not locked", async () => {
    const released: unknown[] = []
    expect(await createPgSchemaMigrator({ pool: connect(async () => ({ rows: [] }), released) }).apply()).toMatchObject({ applied: false, reason: "SCHEMA_LOCKED" })
    expect(released.every((error) => error === undefined)).toBe(true)
  })

  it("destroys a connection it cannot unlock with the error that broke it, or says that the unlock failed", async () => {
    for (const reads of [true, false]) {
      const released: unknown[] = []
      const pool = connect(async (text) => {
        if (text.includes("pg_try_advisory_lock")) return { rows: [{ locked: true }] }
        if (text.includes("pg_advisory_unlock") || !reads) throw new Error("connection reset")
        return { rows: text.includes("to_regclass") ? [{ present: true }] : text.includes("migration_id") ? [{ migration_id: "newer/0001_baseline" }] : [] }
      }, released)
      const run = createPgSchemaMigrator({ pool }).apply()
      if (reads) expect(await run).toMatchObject({ reason: "SCHEMA_AHEAD" }); else await expect(run).rejects.toThrow("connection reset")
      expect(released).toEqual([new Error(reads ? "advisory unlock failed" : "connection reset")])
    }
  })

  it("names what is wrong with a schema name, and locks each schema on its own", () => {
    expect(() => createPgSchemaMigrator({ pool: connect(async () => ({ rows: [] }), []), schema: "a b" })).toThrow(/PostgreSQL.*schema name/)
    expect(pgSchemaLockKey("app")).toBe("xonava:framework-schema:app")
  })
})

describe("the MySQL connection and its lock", () => {
  it("treats a lock query without an answer as not locked", async () => {
    const pool = { getConnection: async () => ({ query: async () => [[]], release: () => undefined }) }
    expect(await createMySqlSchemaMigrator({ pool: pool as never }).apply()).toMatchObject({ applied: false, reason: "SCHEMA_LOCKED" })
  })

  it("gives a connection back that cannot be destroyed, and names what is wrong with a database name", async () => {
    let released = 0
    const pool = { getConnection: async () => ({
      query: async (sql: string) => { if (sql.includes("RELEASE_LOCK")) throw new Error("gone"); return [sql.includes("GET_LOCK") ? [{ locked: 1 }] : sql.includes("TABLES") ? [{ present: 1 }] : sql.includes("migration_id") ? [{ migration_id: "newer/0001_baseline" }] : []] },
      release: () => { released += 1 },
    }) }
    expect(await createMySqlSchemaMigrator({ pool: pool as never }).apply()).toMatchObject({ reason: "SCHEMA_AHEAD" })
    expect(released).toBe(1)
    expect(() => createMySqlSchemaMigrator({ pool: pool as never, database: "a b" })).toThrow(/database name/)
  })
})

describe("the D1 lease", () => {
  const spied = (d1: FakeD1, onBatch: () => void) => new Proxy(d1 as unknown as D1MigrationDatabase, { get: (target, key) => (key === "batch"
    ? async (statements: D1MigrationStatement[]) => { onBatch(); return target.batch(statements) }
    : (target as never)[key]) })

  it("runs until the ttl from the last migration, so a second applier waits that long and no longer", async () => {
    const d1 = createFakeD1()
    opened.push(d1)
    let now = 1_000
    const leases: number[] = []
    const owners = new Set<string>()
    const lease = () => d1.sqlite.prepare(`SELECT owner, expires_at_ms FROM ${D1_APPLY_LOCK_TABLE}`).get() as { owner: string; expires_at_ms: number }
    const database = spied(d1, () => { leases.push(lease().expires_at_ms); owners.add(lease().owner); now += 100 })
    await createD1SchemaMigrator({ database, domains: ["cache", "leases"], lockTtlMs: 500, now: () => now }).apply()
    expect(leases).toEqual([1_500, 1_600, 1_700])
    expect([...owners]).toEqual([expect.stringMatching(/^cli-[a-z0-9]{1,10}$/)])
  })

  it("lasts ten minutes when nothing else is said, and only its owner's apply removes it", async () => {
    const d1 = createFakeD1()
    opened.push(d1)
    let expires = 0
    const database = spied(d1, () => { expires = (d1.sqlite.prepare(`SELECT expires_at_ms AS at FROM ${D1_APPLY_LOCK_TABLE}`).get() as { at: number }).at })
    await createD1SchemaMigrator({ database, domains: ["base"], now: () => 0 }).apply()
    expect(expires).toBe(600_000)
    d1.sqlite.exec(`INSERT INTO ${D1_APPLY_LOCK_TABLE} VALUES (1, 'me', 5)`)
    await createD1SchemaMigrator({ database, owner: "me" }).status()
    expect(d1.sqlite.prepare(`SELECT count(*) AS n FROM ${D1_APPLY_LOCK_TABLE}`).get()).toEqual({ n: 1 })
  })

  it("is lost when its row disappears: nothing more is applied", async () => {
    const d1 = createFakeD1()
    opened.push(d1)
    let batches = 0
    const database = spied(d1, () => { if (++batches === 1) d1.sqlite.exec(`DELETE FROM ${D1_APPLY_LOCK_TABLE}`) })
    expect(await createD1SchemaMigrator({ database }).apply()).toMatchObject({ applied: false, reason: "SCHEMA_LOCKED", migrations: ["base/0001_baseline"] })
  })
})
