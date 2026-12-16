import { describe, expect, it } from "vitest"
import { classifySchema } from "../classify"

const shipped = ["0001_a", "0002_b", "0003_version", "0004_d"]
const base = { shipped, versionMigration: "0003_version" }

describe("classifySchema", () => {
  it("is uninitialised when there is no version table and no framework table: everything is pending and an apply may run", () => {
    expect(classifySchema({ ...base, recorded: null, hasFrameworkTables: false })).toEqual({ state: "uninitialised", pending: shipped, unknown: [], canApply: true })
  })

  it("is unversioned when framework tables exist without records: an apply is refused, with the way out", () => {
    for (const recorded of [null, []]) {
      const c = classifySchema({ ...base, recorded, hasFrameworkTables: true })
      expect(c).toMatchObject({ state: "unversioned", pending: shipped, unknown: [], canApply: false, reason: "SCHEMA_UNVERSIONED" })
      expect(c.explanation).toContain("0003_version")
    }
  })

  it("lets a rerunnable dialect apply from an unversioned database, saying so", () => {
    const c = classifySchema({ ...base, recorded: null, hasFrameworkTables: true, rerunnable: true })
    expect(c).toMatchObject({ state: "unversioned", pending: shipped, canApply: true })
    expect(c.reason).toBeUndefined()
    expect(c.explanation).toContain("idempotent")
  })

  it("treats an empty version table without framework tables as uninitialised only when no table exists, never as current", () => {
    expect(classifySchema({ ...base, recorded: [], hasFrameworkTables: false })).toMatchObject({ state: "pending", pending: shipped, canApply: true })
  })

  it("is current when every shipped migration is recorded", () => {
    expect(classifySchema({ ...base, recorded: [...shipped], hasFrameworkTables: true })).toEqual({ state: "current", pending: [], unknown: [], canApply: true })
  })

  it("is pending with the missing ids in shipping order when only the tail is missing", () => {
    expect(classifySchema({ ...base, recorded: shipped.slice(0, 2), hasFrameworkTables: true })).toEqual({ state: "pending", pending: ["0003_version", "0004_d"], unknown: [], canApply: true })
  })

  it("is ahead when the database records a migration this build does not ship, and refuses", () => {
    const c = classifySchema({ ...base, recorded: [...shipped, "0005_future"], hasFrameworkTables: true })
    expect(c).toMatchObject({ state: "ahead", pending: [], unknown: ["0005_future"], canApply: false, reason: "SCHEMA_AHEAD" })
    expect(c.explanation).toContain("newer framework schema")
    // Ahead wins over pending: a newer schema is never touched, whatever else is missing.
    expect(classifySchema({ ...base, recorded: ["0001_a", "0009_x"], hasFrameworkTables: true })).toMatchObject({ state: "ahead", pending: ["0002_b", "0003_version", "0004_d"], canApply: false })
  })

  it("is inconsistent when a later migration is recorded although an earlier one is not", () => {
    const c = classifySchema({ ...base, recorded: ["0001_a", "0003_version", "0004_d"], hasFrameworkTables: true })
    expect(c).toMatchObject({ state: "inconsistent", pending: ["0002_b"], canApply: false, reason: "SCHEMA_INCONSISTENT" })
    expect(c.explanation).toContain("0002_b")
    expect(classifySchema({ ...base, recorded: ["0004_d"], hasFrameworkTables: true })).toMatchObject({ state: "inconsistent", pending: ["0001_a", "0002_b", "0003_version"] })
  })

  it("does not mistake the order of the records for the order of the migrations", () => {
    expect(classifySchema({ ...base, recorded: [...shipped].reverse(), hasFrameworkTables: true }).state).toBe("current")
  })
})
