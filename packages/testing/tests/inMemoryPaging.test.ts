import { describe, expect, it } from "vitest"
import { pageInMemoryRows } from "./inMemoryPaging"

describe("pageInMemoryRows offset pages", () => {
  const rows = Array.from({ length: 5 }, (_, index) => ({ id: index }))
  it("carries a total only when asked, and page info only when probing", () => {
    expect(pageInMemoryRows(rows, { pagination: { kind: "offset", page: 1, pageSize: 2 } }, 10)).toEqual({ rows: rows.slice(0, 2), page: 1, pageSize: 2 })
    expect(pageInMemoryRows(rows, { pagination: { kind: "offset", page: 1, pageSize: 2, includeTotal: true } }, 10).rowCount).toBe(5)
    const probed = pageInMemoryRows(rows, { pagination: { kind: "offset", page: 3, pageSize: 2, probeNextPage: true } }, 10)
    expect(probed.rows).toEqual([rows[4]])
    expect(probed.pageInfo).toEqual({ kind: "offset", page: 3, pageSize: 2, hasNextPage: false, hasPreviousPage: true })
    expect(probed).not.toHaveProperty("rowCount")
    expect(pageInMemoryRows(rows, { pagination: { kind: "offset", page: 2, pageSize: 2, probeNextPage: true } }, 10).pageInfo).toMatchObject({ hasNextPage: true })
    expect(pageInMemoryRows(rows, { pagination: { kind: "offset", page: 1, pageSize: 5, probeNextPage: true } }, 10).pageInfo).toMatchObject({ hasNextPage: false, hasPreviousPage: false })
  })
})
