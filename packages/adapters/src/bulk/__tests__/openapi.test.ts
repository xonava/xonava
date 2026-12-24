import { describe, expect, it } from "vitest"
import { defineBulk } from "@xonava/core/bulk"
import { bulkOpenApiPaths } from "../openapi"

const entity = { name: "doc_item", primaryKey: "id", fields: { id: { type: "string" }, sku: { type: "string" } } }
const imports = { mode: "create" as const, fields: ["sku"], maxRows: 10, batchSize: 1, onError: "stop" as const }

describe("bulkOpenApiPaths", () => {
  it("documents only the declared sections, under the base path", () => {
    const both = bulkOpenApiPaths(defineBulk({ moduleKey: "m", entity }, { import: imports, export: { fields: ["sku"], maxRows: 10 } }), "/x")
    expect(Object.entries(both).map(([path, operations]) => `${Object.keys(operations as object).sort().join(",")} ${path}`).sort()).toMatchSnapshot()
    expect(JSON.stringify(both)).toMatchSnapshot()
    expect(Object.keys(bulkOpenApiPaths(defineBulk({ moduleKey: "m", entity }, { import: imports }), "/x")).some((path) => path.includes("export"))).toBe(false)
    expect(Object.keys(bulkOpenApiPaths(defineBulk({ moduleKey: "m", entity }, { export: { fields: ["sku"], maxRows: 10 } }), "/x")).every((path) => path.startsWith("/x/exports"))).toBe(true)
  })
})
