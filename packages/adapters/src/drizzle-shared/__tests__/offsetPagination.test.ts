import { describe, expect, it } from "vitest"
import { offsetFetchLimit, offsetWindow } from "../pagination"

describe("offsetFetchLimit", () => {
  it("reads exactly the page, or one row more when the page probes for a next page", () => {
    expect(offsetFetchLimit(10, false)).toBe(10)
    expect(offsetFetchLimit(10, true)).toBe(11)
    expect(offsetFetchLimit(1, true)).toBe(2)
  })
})

describe("offsetWindow", () => {
  const rows = [1, 2, 3, 4, 5]
  it("returns a copy of the rows and no page info when it did not probe", () => {
    const window = offsetWindow(rows, 1, 5, false)
    expect(window).toEqual({ rows })
    expect(window.rows).not.toBe(rows)
    expect(offsetWindow(rows, 1, 2, false).rows).toEqual(rows)
  })

  it("drops the probe row and reports a next page exactly when more than a page was read", () => {
    expect(offsetWindow(rows, 1, 4, true)).toEqual({ rows: [1, 2, 3, 4], pageInfo: { kind: "offset", page: 1, pageSize: 4, hasNextPage: true, hasPreviousPage: false } })
    expect(offsetWindow(rows, 2, 5, true)).toEqual({ rows, pageInfo: { kind: "offset", page: 2, pageSize: 5, hasNextPage: false, hasPreviousPage: true } })
    expect(offsetWindow([], 3, 5, true)).toEqual({ rows: [], pageInfo: { kind: "offset", page: 3, pageSize: 5, hasNextPage: false, hasPreviousPage: true } })
    expect(offsetWindow([1, 2], 1, 1, true).rows).toEqual([1])
  })
})
