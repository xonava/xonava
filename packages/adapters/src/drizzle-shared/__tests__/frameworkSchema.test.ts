import { ConfigurationError } from "@xonava/core/domain"
import { describe, expect, it } from "vitest"
import { assertAppliedFrameworkMigrations, FRAMEWORK_SCHEMA_VERSION_CHECK_KEY, FRAMEWORK_SCHEMA_VERSION_TABLE, frameworkIdentifier, requiredFrameworkMigrations, resolveFrameworkTableNames } from "../frameworkSchema"

const configurationError = (run: () => unknown, message: string) => {
  let caught: unknown
  try { run() } catch (error) { caught = error }
  expect(caught).toBeInstanceOf(ConfigurationError)
  expect((caught as Error).message).toContain(message)
}

describe("framework schema helpers", () => {
  it("names the version table and the startup check", () => {
    expect(FRAMEWORK_SCHEMA_VERSION_TABLE).toBe("xonava_schema_version")
    expect(FRAMEWORK_SCHEMA_VERSION_CHECK_KEY).toBe("framework-schema-version")
  })

  it("accepts ASCII word identifiers of 1 to 63 characters and rejects everything else without echoing it", () => {
    expect(frameworkIdentifier("D1", "a", "table name")).toBe("a")
    expect(frameworkIdentifier("D1", "_A9_z", "table name")).toBe("_A9_z")
    expect(frameworkIdentifier("D1", `a${"b".repeat(62)}`, "table name")).toHaveLength(63)
    for (const value of ["", "9a", "a-b", "a b", "a.b", `a${"b".repeat(63)}`, "x;DROP", " a", "a\n", 7, null, undefined]) {
      configurationError(() => frameworkIdentifier("PostgreSQL", value, "schema name"), "Unsafe PostgreSQL schema name")
    }
  })

  it("merges table overrides into the defaults", () => {
    const defaults = Object.freeze({ one: "first", two: "second" })
    expect(resolveFrameworkTableNames("D1", defaults, undefined)).toBe(defaults)
    const resolved = resolveFrameworkTableNames("D1", defaults, { two: "renamed" })
    expect(resolved).toEqual({ one: "first", two: "renamed" })
    expect(Object.isFrozen(resolved)).toBe(true)
    expect(resolveFrameworkTableNames("D1", defaults, {})).toEqual(defaults)
    expect(resolveFrameworkTableNames("D1", defaults, { one: undefined })).toEqual(defaults)
  })

  it("rejects malformed overrides, unknown keys and unsafe names", () => {
    const defaults = { one: "first" }
    configurationError(() => resolveFrameworkTableNames("D1", defaults, null), "D1 framework table overrides must be an object")
    configurationError(() => resolveFrameworkTableNames("D1", defaults, "first"), "D1 framework table overrides must be an object")
    configurationError(() => resolveFrameworkTableNames("D1", defaults, { "tw-o!": "x" }), "Unknown D1 framework table \"two\"")
    configurationError(() => resolveFrameworkTableNames("D1", defaults, { [`${"k".repeat(70)}`]: "x" }), `Unknown D1 framework table "${"k".repeat(64)}"`)
    configurationError(() => resolveFrameworkTableNames("D1", defaults, { toString: "x" }), "Unknown D1 framework table \"toString\"")
    configurationError(() => resolveFrameworkTableNames("MySQL", defaults, { one: "bad name" }), "Unsafe MySQL table name")
  })

  it("defaults the required migrations and validates an explicit list", () => {
    const defaults = ["0001_a"]
    expect(requiredFrameworkMigrations("D1", undefined, defaults)).toBe(defaults)
    expect(requiredFrameworkMigrations("D1", ["0001_a", "0002_b"], defaults)).toEqual(["0001_a", "0002_b"])
    for (const value of [null, "0001_a", [], [""], [" "], ["0001_a", 2], ["0001_a", "0001_a"]]) {
      configurationError(() => requiredFrameworkMigrations("D1", value, defaults), "D1 required framework migrations must be a non-empty list of distinct migration ids")
    }
  })

  it("names the missing table, the missing migrations, or passes", () => {
    const required = ["0001_a", "0002_b", "0003_c"]
    configurationError(() => assertAppliedFrameworkMigrations("PostgreSQL", "public.xonava_schema_version", required, null), "PostgreSQL framework schema version table public.xonava_schema_version is missing, so the schema version cannot be verified (missing: 0001_a, 0002_b, 0003_c). Fix: apply the reference migrations.")
    configurationError(() => assertAppliedFrameworkMigrations("MySQL", "xonava_schema_version", required, ["0001_a"]), "MySQL framework schema is missing reference migrations: 0002_b, 0003_c (not recorded in xonava_schema_version). Fix: apply the reference migrations.")
    configurationError(() => assertAppliedFrameworkMigrations("D1", "v", required, []), "D1 framework schema is missing reference migrations: 0001_a, 0002_b, 0003_c (not recorded in v). Fix: apply the reference migrations.")
    expect(() => assertAppliedFrameworkMigrations("D1", "v", required, ["0003_c", "9999_later", "0001_a", "0002_b"])).not.toThrow()
  })
})
