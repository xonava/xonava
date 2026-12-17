import { describe, expect, it } from "vitest"
import { assertHttpPaginationParameters } from "../list"

describe("HTTP cursor parameter contract", () => {
  it("rejects ambiguous cursor/offset and dual-direction parameters", () => {
    expect(() => assertHttpPaginationParameters({ cursor: "x", page: "2" }, "cursor")).toThrow(/cannot be combined/)
    expect(() => assertHttpPaginationParameters({ cursor: "x", before: "y" }, "cursor")).toThrow(/cannot be combined/)
  })
  it("rejects cursor parameters on offset routes", () => {
    expect(() => assertHttpPaginationParameters({ cursor: "x" }, "offset")).toThrow(/not enabled/)
  })
  it("accepts one pagination strategy without ambiguity", () => {
    expect(() => assertHttpPaginationParameters({ page: "2", pageSize: "10" }, "offset")).not.toThrow()
    expect(() => assertHttpPaginationParameters({ cursor: "x", limit: "10" }, "cursor")).not.toThrow()
  })
  it("refuses page and pageSize outright when the route refuses offset parameters (CRUD()), and only then", () => {
    for (const raw of [{ page: "2" }, { pageSize: "5" }, { page: "1", pageSize: "5" }, { limit: "5", page: "1" }, { cursor: "x", pageSize: "5" }]) {
      expect(() => assertHttpPaginationParameters(raw, "cursor", true)).toThrow(/Fix: use limit with cursor or before/)
      expect(() => assertHttpPaginationParameters(raw, "cursor", true)).toThrow(/not accepted by a cursor-paginated list/)
    }
    expect(() => assertHttpPaginationParameters({ page: "2" }, "cursor", false)).not.toThrow()
    expect(() => assertHttpPaginationParameters({ page: "2" }, "cursor")).not.toThrow()
    expect(() => assertHttpPaginationParameters({ page: "2", pageSize: "3" }, "offset", true)).not.toThrow()
    expect(() => assertHttpPaginationParameters({ limit: "5" }, "cursor", true)).not.toThrow()
    expect(() => assertHttpPaginationParameters({ cursor: "x", limit: "5" }, "cursor", true)).not.toThrow()
    expect(() => assertHttpPaginationParameters({}, "cursor", true)).not.toThrow()
  })
})
