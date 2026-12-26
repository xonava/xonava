import { ConfigurationError } from "@xonava/core/domain"
import { describe, expect, it } from "vitest"
import { assertDomainsApplied, FRAMEWORK_SCHEMA_VERSION_CHECK_KEY, FRAMEWORK_SCHEMA_VERSION_TABLE, frameworkIdentifier, resolveFrameworkTableNames, tablesOfDomains } from "../frameworkSchema"
import { FRAMEWORK_DOMAINS, resolveFrameworkDomains } from "../frameworkDomains"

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

  it("names the missing table, the missing domains with the command that adds them, or passes", () => {
    const shipped = ["base/0001_baseline", "legal-holds/0001_baseline", "cache/0001_baseline", "jobs/0001_baseline", "jobs/0002_more"]
    const domains = resolveFrameworkDomains(["jobs", "cache"])
    configurationError(() => assertDomainsApplied("PostgreSQL", "public.v", shipped, domains, null), "PostgreSQL framework schema version table public.v is missing, so this database holds no framework schema (needed: base, legal-holds, cache, jobs). Fix: run `xonava migrate apply --domains base,legal-holds,cache,jobs --yes`, or name in `domains` only the domains this application uses.")
    configurationError(() => assertDomainsApplied("D1", "v", shipped, domains, ["base/0001_baseline", "legal-holds/0001_baseline", "cache/0001_baseline", "jobs", "jobs/0001_baseline"]), "D1 framework schema is missing the domains jobs (not recorded in v: jobs/0002_more). Fix: run `xonava migrate apply --domains jobs --yes`")
    configurationError(() => assertDomainsApplied("D1", "v", shipped, FRAMEWORK_DOMAINS, []), "Fix: run `xonava migrate apply --yes`")
    expect(() => assertDomainsApplied("D1", "v", shipped, domains, [...shipped, "0001_framework", "jobs/0009_later"])).not.toThrow()
  })

  it("picks the tables of the selected domains", () => {
    const names = { jobs: "jobs", jobProgress: "job_progress", schedules: "schedules" }
    expect(tablesOfDomains("postgres", { jobs: 1, jobProgress: 2, schedules: 3 }, names, ["base", "jobs"])).toEqual([1, 2])
  })
})
