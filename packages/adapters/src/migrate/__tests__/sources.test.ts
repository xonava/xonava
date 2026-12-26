import { readdirSync } from "node:fs"
import { fileURLToPath } from "node:url"
import { describe, expect, it } from "vitest"
import { D1_FRAMEWORK_MIGRATIONS } from "../../drizzle-d1/schema/frameworkSchema"
import { MYSQL_FRAMEWORK_MIGRATIONS } from "../../drizzle-mysql/schema/frameworkSchema"
import { PG_FRAMEWORK_MIGRATIONS } from "../../drizzle-pg/schema/frameworkSchema"
import { retargetPgMigration } from "../pg"
import { d1Statements, failureMessage, mysqlStatements, readShippedMigration, type MigrationDialect } from "../sources"

const root = (dialect: MigrationDialect): string => fileURLToPath(new URL(`../../../migrations/${dialect}`, import.meta.url))
const onDisk = (dialect: MigrationDialect): string[] => readdirSync(root(dialect), { recursive: true }).map(String).filter((name) => name.endsWith(".sql")).map((name) => name.slice(0, -4)).sort()

describe("shipped migration lists", () => {
  it("name exactly the files the package ships, per dialect, in file order", () => {
    expect(onDisk("postgres")).toEqual([...PG_FRAMEWORK_MIGRATIONS].sort())
    expect(onDisk("mysql")).toEqual([...MYSQL_FRAMEWORK_MIGRATIONS].sort())
    expect(onDisk("d1")).toEqual([...D1_FRAMEWORK_MIGRATIONS].sort())
  })

  it("record the domain before its first table and the file after its last", () => {
    for (const [dialect, ids] of [["postgres", PG_FRAMEWORK_MIGRATIONS], ["mysql", MYSQL_FRAMEWORK_MIGRATIONS], ["d1", D1_FRAMEWORK_MIGRATIONS]] as const) {
      for (const id of ids) {
        const source = readShippedMigration(dialect, id, ids)
        const domain = id.split("/")[0]!
        const marker = source.indexOf(`'${domain}'`), own = source.indexOf(`'${id}'`)
        const creates = [...source.matchAll(/^CREATE (?:TABLE|(?:UNIQUE )?INDEX)/gm)].map((match) => match.index)
        expect(marker, `${dialect} ${id}`).toBeGreaterThan(0)
        expect(own, `${dialect} ${id}`).toBeGreaterThan(Math.max(marker, ...creates))
        // The base domain creates the table it is recorded in.
        if (domain !== "base") expect(marker, `${dialect} ${id}`).toBeLessThan(Math.min(...creates))
      }
    }
  })
})

describe("readShippedMigration", () => {
  it("reads a shipped file and refuses anything else, whatever it looks like", () => {
    expect(readShippedMigration("postgres", "base/0001_baseline", PG_FRAMEWORK_MIGRATIONS)).toContain("CREATE SCHEMA")
    for (const id of ["../base/0001_baseline", "base/../base/0001_baseline", "base/0001_baseline.sql", "0001_baseline", "base/9999_missing", "", "base/0001_baseline\u0000", "/etc/passwd", "base/0001_BASELINE"]) {
      expect(() => readShippedMigration("postgres", id, PG_FRAMEWORK_MIGRATIONS), id).toThrow(/Unknown postgres framework migration/)
    }
    // A well-formed id of a file that exists is still refused when the build's list does not name it.
    expect(() => readShippedMigration("postgres", "cache/0001_baseline", ["base/0001_baseline"])).toThrow(/Unknown/)
  })

  it("never echoes an unsafe id back verbatim", () => {
    try { readShippedMigration("mysql", "../../secret\nboom", MYSQL_FRAMEWORK_MIGRATIONS) } catch (error) { expect((error as Error).message).not.toContain("\n"); expect((error as Error).message).not.toContain("..") }
  })
})

describe("statement splitting", () => {
  it("splits MySQL files on semicolons outside quotes and drops comment lines", () => {
    expect(mysqlStatements("-- a; comment\nCREATE TABLE t (a INT);\n-- more\nINSERT INTO t VALUES ('x;y');\n\n  ;  \nSELECT 1")).toEqual(["CREATE TABLE t (a INT)", "INSERT INTO t VALUES ('x;y')", "SELECT 1"])
  })
  it("keeps every shipped MySQL statement whole (no statement is cut inside a string)", () => {
    for (const id of MYSQL_FRAMEWORK_MIGRATIONS) for (const statement of mysqlStatements(readShippedMigration("mysql", id, MYSQL_FRAMEWORK_MIGRATIONS))) expect((statement.match(/'/g) ?? []).length % 2, `${id}: ${statement.slice(0, 60)}`).toBe(0)
  })
  it("takes D1 files one statement per line", () => {
    expect(d1Statements("-- c\n\nCREATE TABLE a (x);\n  CREATE INDEX i ON a (x);  \n-- d")).toEqual(["CREATE TABLE a (x);", "CREATE INDEX i ON a (x);"])
  })
})

describe("retargetPgMigration", () => {
  it("renames the reference schema and leaves the default as it is", () => {
    expect(retargetPgMigration("CREATE TABLE framework_test.a (x int); -- framework_test", "app")).toBe("CREATE TABLE app.a (x int); -- app")
    expect(retargetPgMigration("CREATE TABLE framework_test.a (x int)", "framework_test")).toBe("CREATE TABLE framework_test.a (x int)")
  })
})

describe("failureMessage", () => {
  it("keeps the first line, bounded", () => {
    expect(failureMessage(new Error("first\nsecond"))).toBe("first")
    expect(failureMessage("plain")).toBe("plain")
    expect(failureMessage(new Error("x".repeat(500)))).toHaveLength(300)
  })
})
