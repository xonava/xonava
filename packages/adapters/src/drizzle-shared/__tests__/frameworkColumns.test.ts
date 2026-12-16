import { ConfigurationError } from "@xonava/core/domain"
import { describe, expect, it } from "vitest"
import { assertFrameworkColumnsMatch, baseSqlType, type ExpectedFrameworkTable, type LiveFrameworkColumn, type LiveFrameworkTables } from "../frameworkColumns"
import { runNamedSchemaCheck, schemaCheckKey } from "../frameworkSchema"

const expected: ExpectedFrameworkTable[] = [
  { name: "jobs", columns: [
    { name: "id", type: "text", notNull: true, primaryKey: true },
    { name: "kind", type: "text", notNull: true, primaryKey: false },
    { name: "note", type: "text", notNull: false, primaryKey: false },
  ] },
  { name: "pairs", columns: [
    { name: "a", type: "integer", notNull: false, primaryKey: true },
    { name: "b", type: "integer", notNull: false, primaryKey: true },
  ] },
]
const col = (type: string, notNull: boolean, primaryKey = false): LiveFrameworkColumn => ({ type, notNull, primaryKey })
const healthy = (): Map<string, Map<string, LiveFrameworkColumn>> => new Map([
  ["jobs", new Map([["id", col("TEXT", true, true)], ["kind", col("text", true)], ["note", col("text", false)], ["extra", col("text", false)]])],
  ["pairs", new Map([["a", col("integer", false, true)], ["b", col("integer", false, true)]])],
  ["unrelated", new Map([["x", col("text", false)]])],
])
const message = (live: LiveFrameworkTables) => { try { assertFrameworkColumnsMatch("Test", expected, live, baseSqlType); return undefined } catch (error) { expect(error).toBeInstanceOf(ConfigurationError); return (error as Error).message } }
const PREFIX = "Test framework schema differs from the shipped schema"

describe("assertFrameworkColumnsMatch", () => {
  it("passes when every shipped table and column exists, ignoring extra tables, extra columns and type case", () => {
    expect(message(healthy())).toBeUndefined()
  })

  it("lists a missing table and its name only", () => {
    const live = healthy(); live.delete("pairs")
    expect(message(live)).toBe(`${PREFIX} (missing tables: pairs). Fix: apply the reference migrations, or correct the datasource configuration.`)
  })

  it("lists missing columns as table.column", () => {
    const live = healthy(); live.get("jobs")!.delete("kind"); live.get("jobs")!.delete("note")
    expect(message(live)).toBe(`${PREFIX} (missing columns: jobs.kind, jobs.note). Fix: apply the reference migrations, or correct the datasource configuration.`)
  })

  it("lists a changed type without naming either type", () => {
    const live = healthy(); live.get("jobs")!.set("kind", col("bigint", true))
    expect(message(live)).toBe(`${PREFIX} (column types differ: jobs.kind). Fix: apply the reference migrations, or correct the datasource configuration.`)
  })

  it("lists a changed nullability of a non-key column in both directions", () => {
    const live = healthy(); live.get("jobs")!.set("kind", col("text", false)); live.get("jobs")!.set("note", col("text", true))
    expect(message(live)).toBe(`${PREFIX} (column nullability differs: jobs.kind, jobs.note). Fix: apply the reference migrations, or correct the datasource configuration.`)
  })

  it("ignores the nullability of primary key columns", () => {
    const live = healthy(); live.get("jobs")!.set("id", col("text", false, true)); live.get("pairs")!.set("a", col("integer", true, true))
    expect(message(live)).toBeUndefined()
  })

  it("lists tables whose primary key lost, gained or changed a column", () => {
    const lost = healthy(); lost.get("jobs")!.set("id", col("text", true, false))
    expect(message(lost)).toBe(`${PREFIX} (primary keys differ: jobs). Fix: apply the reference migrations, or correct the datasource configuration.`)
    const gained = healthy(); gained.get("pairs")!.set("b", col("integer", false, false))
    expect(message(gained)).toBe(`${PREFIX} (primary keys differ: pairs). Fix: apply the reference migrations, or correct the datasource configuration.`)
    const moved = healthy(); moved.get("jobs")!.set("kind", col("text", true, true))
    expect(message(moved)).toBe(`${PREFIX} (primary keys differ: jobs). Fix: apply the reference migrations, or correct the datasource configuration.`)
    const swapped = healthy(); swapped.get("pairs")!.set("a", col("integer", false, false)); swapped.get("pairs")!.set("b", col("integer", false, true))
    expect(message(swapped)).toBe(`${PREFIX} (primary keys differ: pairs). Fix: apply the reference migrations, or correct the datasource configuration.`)
  })

  it("joins several names with a comma and a space", () => {
    const live = healthy(); live.get("jobs")!.set("kind", col("bigint", true)); live.get("jobs")!.set("note", col("bigint", false))
    live.get("jobs")!.set("id", col("text", true, false)); live.get("pairs")!.set("a", col("integer", false, false))
    expect(message(live)).toBe(`${PREFIX} (column types differ: jobs.kind, jobs.note; primary keys differ: jobs, pairs). Fix: apply the reference migrations, or correct the datasource configuration.`)
  })

  it("detects a primary key that moved to another column of the same size", () => {
    const live = healthy(); live.get("jobs")!.set("id", col("text", true, false)); live.get("jobs")!.set("kind", col("text", true, true))
    expect(message(live)).toBe(`${PREFIX} (primary keys differ: jobs). Fix: apply the reference migrations, or correct the datasource configuration.`)
  })

  it("reports every kind of difference together, in a fixed order", () => {
    const live = healthy(); live.delete("pairs"); live.get("jobs")!.delete("kind"); live.get("jobs")!.set("note", col("bigint", true))
    expect(message(live)).toBe(`${PREFIX} (missing tables: pairs; missing columns: jobs.kind; column types differ: jobs.note; column nullability differs: jobs.note). Fix: apply the reference migrations, or correct the datasource configuration.`)
  })

  it("does not leak types or values", () => {
    const live = healthy(); live.get("jobs")!.set("kind", col("secret_type", true))
    expect(message(live)).not.toContain("secret_type")
  })
})

describe("baseSqlType", () => {
  it("lower-cases, collapses spaces and drops character set and collation clauses", () => {
    expect(baseSqlType("VARCHAR(255)  CHARACTER  SET utf8mb4 COLLATE utf8mb4_0900_bin")).toBe("varchar(255)")
    expect(baseSqlType("varchar(8) CHARSET ascii COLLATE ascii_bin")).toBe("varchar(8)")
    expect(baseSqlType("  Bigint   Unsigned ")).toBe("bigint unsigned")
  })
})

describe("schemaCheckKey and runNamedSchemaCheck", () => {
  it("keys a check per datasource, or with the bare prefix that satisfies no requirement", () => {
    expect(schemaCheckKey("reporting")).toBe("framework-schema-version:reporting")
    expect(schemaCheckKey(undefined)).toBe("framework-schema-version")
  })

  it("names the datasource in a ConfigurationError and leaves other errors and passes alone", async () => {
    await expect(runNamedSchemaCheck("reporting", async () => { throw new ConfigurationError("behind") })).rejects.toThrow(new ConfigurationError("framework schema check failed for datasource reporting: behind. Fix: for datasource reporting, apply the reference migrations, or correct the datasource configuration."))
    await expect(runNamedSchemaCheck(undefined, async () => { throw new ConfigurationError("behind") })).rejects.toThrow(new ConfigurationError("behind"))
    const driver = new Error("connection reset")
    await expect(runNamedSchemaCheck("reporting", async () => { throw driver })).rejects.toBe(driver)
    await expect(runNamedSchemaCheck("reporting", async () => undefined)).resolves.toBeUndefined()
  })
})
