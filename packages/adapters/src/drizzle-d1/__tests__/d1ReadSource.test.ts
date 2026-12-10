import { describe, expect, it } from "vitest"
import { assertDatasourceReadCapabilities, primaryReadSource } from "@xonava/core/persistence"
import { d1DatasourceCapabilities, d1ReadSource } from "../d1ReadSource"

describe("D1 read source", () => {
  it("proves everything but transaction, from its one primary database", () => {
    expect(d1ReadSource()).toEqual(primaryReadSource())
    expect(d1ReadSource().proves).toEqual(["strong", "session", "eventual", "bounded-stale"])
    expect(d1ReadSource().proves).not.toContain("transaction")
    expect(d1ReadSource().topology).toBe("primary")
  })
  it("declares matching datasource capabilities that pass core validation", () => {
    expect(d1DatasourceCapabilities()).toEqual({ readConsistency: ["strong", "session", "eventual", "bounded-stale"], topology: "primary", writable: true, localTransactions: true })
    expect(assertDatasourceReadCapabilities(d1DatasourceCapabilities(), undefined)).toBe("primary")
  })
})
