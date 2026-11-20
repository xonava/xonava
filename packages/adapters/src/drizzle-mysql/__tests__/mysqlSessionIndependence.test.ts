import { describe, expect, it } from "vitest"
import { MySqlDialect, datetime, int, mysqlSchema, mysqlTable, timestamp, varchar } from "drizzle-orm/mysql-core"
import { ConfigurationError, Predicate } from "@xonava/core/domain"
import { compileDrizzlePredicate, createBinaryCollationGuard } from "../mysqlPredicate"
import { createDrizzleMySqlRepository } from "../drizzleRepository"

const dialect = new MySqlDialect()
const rows = mysqlTable("rows", { id: int("id"), ts: timestamp("ts", { mode: "date", fsp: 3 }), dt: datetime("dt", { mode: "date", fsp: 3 }), tsText: timestamp("ts_text", { mode: "string", fsp: 3 }) })
const map = { id: rows.id, ts: rows.ts, dt: rows.dt, tsText: rows.tsText }
const compiled = (node: Parameters<typeof compileDrizzlePredicate>[0]) => dialect.sqlToQuery(compileDrizzlePredicate(node, map))

describe("MySQL TIMESTAMP predicates are session-zone independent", () => {
  it("binds an instant on a TIMESTAMP column as epoch seconds through FROM_UNIXTIME", () => {
    expect(compiled(Predicate.eq("ts", "2024-01-01T10:00:00Z"))).toMatchObject({ sql: "COALESCE(`rows`.`ts` = FROM_UNIXTIME(CAST(? AS DECIMAL(20,3))), FALSE)", params: ["1704103200.000"] })
    expect(compiled(Predicate.gt("ts", new Date("2024-01-01T11:00:00.123Z"))).params).toEqual(["1704106800.123"])
    expect(compiled(Predicate.eq("tsText", "2024-01-01T10:00:00.007Z")).params).toEqual(["1704103200.007"])
    expect(compiled(Predicate.in("ts", ["2024-01-01T10:00:00Z", "2024-01-01T11:00:00Z"])).params).toEqual(["1704103200.000", "1704106800.000"])
  })

  it("keeps DATETIME columns on a UTC literal", () => {
    expect(compiled(Predicate.eq("dt", "2024-01-01T10:00:00Z")).params).toEqual(["2024-01-01 10:00:00.000"])
  })

  it("compares instants outside the stored range as constants", () => {
    const edge = (iso: string, op: "gt" | "lt" | "eq") => dialect.sqlToQuery(compileDrizzlePredicate(Predicate[op]("ts", iso), map))
    expect(edge("1969-12-31T23:59:59.999Z", "gt")).toMatchObject({ params: [] })
    expect(edge("1969-12-31T23:59:59.999Z", "gt").sql).toBe("COALESCE((`rows`.`ts` is not null or null), FALSE)")
    expect(edge("1969-12-31T23:59:59.999Z", "lt").sql).toBe("COALESCE((`rows`.`ts` is null and null), FALSE)")
    expect(edge("3001-01-19T00:00:00Z", "lt").params).toEqual([])
    expect(edge("3001-01-18T23:59:59.999Z", "eq").params).toEqual(["32536771199.999"])
    expect(edge("1970-01-01T00:00:00Z", "eq").params).toEqual(["0.000"])
  })

  it("passes the engine's own text form through (it is session-zone relative by nature)", () => {
    expect(compiled(Predicate.eq("tsText", "2024-01-01 10:00:00.000")).params).toEqual(["2024-01-01 10:00:00.000"])
  })
})

describe("binary collation guard", () => {
  const people = mysqlTable("people", { id: int("id"), name: varchar("name", { length: 20 }), at: datetime("at", { mode: "date" }) })
  const other = mysqlSchema("other").table("things", { label: varchar("label", { length: 20 }) })
  const recorder = (collation: string, pad = "NO PAD") => {
    const calls: unknown[] = []
    return { calls, db: { execute: async (query: Parameters<typeof dialect.sqlToQuery>[0]) => { calls.push(dialect.sqlToQuery(query)); return [[{ name: "name", collation, pad }, { name: "label", collation, pad }], []] } } }
  }

  it("checks every mapped character column once, then stays cheap", async () => {
    const f = recorder("utf8mb4_0900_bin")
    const verify = createBinaryCollationGuard(f.db, { id: people.id, name: people.name, at: people.at, label: other.label })
    await Promise.all([verify(), verify()])
    await verify()
    expect(f.calls).toHaveLength(2)
    expect(f.calls[0]).toMatchObject({ params: [null, "people", "name"] })
    expect(f.calls[1]).toMatchObject({ params: ["other", "things", "label"] })
  })

  it("groups the mapped columns of one table into one query with the exact statement and parameters", async () => {
    const two = mysqlTable("people", { a: varchar("a", { length: 5 }), b: varchar("b", { length: 5 }) })
    const calls: unknown[] = []
    const f = { calls, db: { execute: async (query: Parameters<typeof dialect.sqlToQuery>[0]) => { calls.push(dialect.sqlToQuery(query)); return [["a", "b"].map((name) => ({ name, collation: "utf8mb4_0900_bin", pad: "NO PAD" })), []] } } }
    await createBinaryCollationGuard(f.db, { a: two.a, b: two.b, nothing: { not: "a column" } })()
    expect(f.calls).toHaveLength(1)
    expect(f.calls[0]).toEqual({ sql: "SELECT c.COLUMN_NAME AS name, c.COLLATION_NAME AS collation, k.PAD_ATTRIBUTE AS pad FROM information_schema.COLUMNS c LEFT JOIN information_schema.COLLATIONS k ON k.COLLATION_NAME = c.COLLATION_NAME WHERE c.TABLE_SCHEMA=COALESCE(?,DATABASE()) AND c.TABLE_NAME=? AND c.COLUMN_NAME IN (?,?)", params: [null, "people", "a", "b"], typings: ["none", "none", "none", "none"] })
  })

  it("fails closed with ConfigurationError and re-checks on the next call", async () => {
    const f = recorder("utf8mb4_general_ci")
    const verify = createBinaryCollationGuard(f.db, { name: people.name })
    await expect(verify()).rejects.toThrow(ConfigurationError)
    await expect(verify()).rejects.toThrow("non-binary collation utf8mb4_general_ci")
    expect(f.calls).toHaveLength(2)
    await expect(createBinaryCollationGuard(recorder("utf8mb4_bin", "PAD SPACE").db, { name: people.name })()).rejects.toThrow("PAD SPACE")
  })

  it("ignores non-character columns and tolerates a map without any", async () => {
    const f = recorder("utf8mb4_general_ci")
    await createBinaryCollationGuard(f.db, { id: people.id, at: people.at })()
    expect(f.calls).toEqual([])
  })

  it("makes a mysqlBinaryCollation repository refuse predicate operations until the schema is binary", async () => {
    const f = recorder("utf8mb4_general_ci")
    const entity = { name: "people", primaryKey: "id", fields: { id: { type: "number" }, name: { type: "string" } } } as never
    const repo = createDrizzleMySqlRepository({ db: f.db as never, table: people, entity, columnMap: { id: people.id, name: people.name }, mysqlBinaryCollation: true })
    const filter = Predicate.eq("name", "a")
    const calls: [string, unknown[]][] = [["findOneWhere", [filter]], ["countUpTo", [filter, 1]], ["findMany", [{ filter }]], ["deleteWhere", [filter, undefined]], ["updateManyWhere", [filter, { name: "b" }]], ["updateOneWhere", [filter, { name: "b" }]]]
    for (const [name, operationArgs] of calls) await expect((repo as unknown as Record<string, (...values: unknown[]) => Promise<unknown>>)[name]!(...operationArgs)).rejects.toThrow(ConfigurationError)
    expect(f.calls.length).toBe(6)
  })

  it("does not add operations a versioned repository lacks", () => {
    const f = recorder("utf8mb4_0900_bin")
    const entity = { name: "people", primaryKey: "id", versionField: "version", fields: { id: { type: "number" }, name: { type: "string" }, version: { type: "number" } } } as never
    const versioned = mysqlTable("people", { id: int("id"), name: varchar("name", { length: 20 }), version: int("version") })
    const repo = createDrizzleMySqlRepository({ db: f.db as never, table: versioned, entity, columnMap: { id: versioned.id, name: versioned.name, version: versioned.version }, mysqlBinaryCollation: true })
    expect("updateManyWhere" in repo).toBe(false)
    expect(typeof repo.findOneWhere).toBe("function")
  })

  it("leaves a repository without mysqlBinaryCollation unguarded", () => {
    const f = recorder("utf8mb4_general_ci")
    const entity = { name: "people", primaryKey: "id", fields: { id: { type: "number" }, name: { type: "string" } } } as never
    const repo = createDrizzleMySqlRepository({ db: f.db as never, table: people, entity, columnMap: { id: people.id, name: people.name } })
    expect(typeof repo.findOneWhere).toBe("function")
    expect(f.calls).toEqual([])
  })
})
