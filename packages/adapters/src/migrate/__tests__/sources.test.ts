import { readdirSync } from "node:fs"
import { fileURLToPath } from "node:url"
import { describe, expect, it } from "vitest"
import { D1_FRAMEWORK_MIGRATIONS } from "../../drizzle-d1/schema/frameworkSchema"
import { MYSQL_FRAMEWORK_MIGRATIONS } from "../../drizzle-mysql/schema/frameworkSchema"
import { PG_FRAMEWORK_MIGRATIONS } from "../../drizzle-pg/schema/frameworkSchema"
import { retargetPgMigration } from "../pg"
import { d1Statements, failureMessage, mysqlStatements, readShippedMigration, type MigrationDialect } from "../sources"

const onDisk = (dialect: MigrationDialect): string[] => readdirSync(fileURLToPath(new URL(`../../../migrations/${dialect}`, import.meta.url))).filter((name) => name.endsWith(".sql")).map((name) => name.slice(0, -4)).sort()

describe("shipped migration lists", () => {
  it("name exactly the files the package ships, per dialect, in file order", () => {
    expect(onDisk("postgres")).toEqual([...PG_FRAMEWORK_MIGRATIONS])
    expect(onDisk("mysql")).toEqual([...MYSQL_FRAMEWORK_MIGRATIONS])
    expect(onDisk("d1")).toEqual([...D1_FRAMEWORK_MIGRATIONS])
  })

  it("record themselves: every file from the version migration on inserts its own id", () => {
    for (const [dialect, ids, version] of [["postgres", PG_FRAMEWORK_MIGRATIONS, "0006_schema_version"], ["mysql", MYSQL_FRAMEWORK_MIGRATIONS, "0007_schema_version"], ["d1", D1_FRAMEWORK_MIGRATIONS, "0006_schema_version"]] as const) {
      for (const id of ids.slice(ids.indexOf(version))) expect(readShippedMigration(dialect, id, ids), `${dialect} ${id}`).toContain(`'${id}'`)
    }
  })
})

describe("readShippedMigration", () => {
  it("reads a shipped file and refuses anything else, whatever it looks like", () => {
    expect(readShippedMigration("postgres", "0001_framework", PG_FRAMEWORK_MIGRATIONS)).toContain("CREATE SCHEMA")
    for (const id of ["../0001_framework", "0001_framework.sql", "9999_missing", "", "0001_framework\u0000", "/etc/passwd", "0001_FRAMEWORK"]) {
      expect(() => readShippedMigration("postgres", id, PG_FRAMEWORK_MIGRATIONS), id).toThrow(/Unknown postgres framework migration/)
    }
    // An id that is well formed but not in the list this build ships is refused, even when a file of that name exists in another dialect.
    expect(() => readShippedMigration("postgres", "0003_schedule_next_run_nullable", PG_FRAMEWORK_MIGRATIONS)).toThrow(/Unknown/)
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
