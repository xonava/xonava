import { describe, expect, it } from "vitest"
import { generateOpenApiDocument } from "../generateOpenApiDocument"
import type { OpenApiDocument, OpenApiJsonObject } from "../types"
import { bindings, entities } from "../../http/__tests__/publicReadFixture"
import { OPTIONS } from "./openapiFixtures"

type Param = { name: string; in: string; required: boolean; description: string; schema: OpenApiJsonObject }

function document(options: { cursors: boolean; exposure: "public" | "authenticated" }): OpenApiDocument {
  const { article } = entities(options.cursors ? { cursors: { cursorTtlMs: 60_000 } } : {})
  return generateOpenApiDocument({ resources: [{ definition: article, routeBindings: bindings("pub.article", "/articles", options.exposure), scope: { scope: "tenant" } }] } as never, OPTIONS)
}
const listParams = (doc: OpenApiDocument): Param[] => (doc.paths["/articles"]!.get!.parameters as Param[])
const listSchema = (doc: OpenApiDocument, name: string): Record<string, any> => doc.components.schemas[name] as Record<string, any>

describe("cursor pagination in the generated document", () => {
  for (const exposure of ["public", "authenticated"] as const) {
    const schemaName = exposure === "public" ? "pub_articlePublicList" : "pub_articleList"
    describe(`${exposure} list`, () => {
      it("documents cursor, before and limit instead of page and pageSize", () => {
        const names = listParams(document({ cursors: true, exposure })).map((param) => param.name)
        expect(names).toEqual(expect.arrayContaining(["cursor", "before", "limit", "fields", "filters", "sorting"]))
        expect(names).not.toContain("page")
        expect(names).not.toContain("pageSize")
      })

      it("keeps page and pageSize, and no cursor parameter, on an offset list", () => {
        const names = listParams(document({ cursors: false, exposure })).map((param) => param.name)
        expect(names).toEqual(expect.arrayContaining(["page", "pageSize"]))
        for (const name of ["cursor", "before", "limit"]) expect(names).not.toContain(name)
      })

      it("describes the cursor binding, the lifetime and the unique sort field", () => {
        const params = listParams(document({ cursors: true, exposure }))
        const cursor = params.find((param) => param.name === "cursor")!
        expect(cursor).toMatchObject({ in: "query", required: false, schema: { type: "string", minLength: 1, maxLength: 32 * 1024 } })
        expect(cursor.description).toContain("bound to the route")
        expect(cursor.description).toContain("expires 60000 ms")
        expect(params.find((param) => param.name === "before")!.description).toContain("startCursor")
        expect(params.find((param) => param.name === "sorting")!.description).toContain("must be one of id")
      })

      it("documents pageInfo and no total on the page", () => {
        const page = listSchema(document({ cursors: true, exposure }), schemaName)
        expect(page.required).toEqual(["rows", "page", "pageSize", "pageInfo"])
        expect(page.properties).not.toHaveProperty("rowCount")
        expect(page.properties.pageInfo).toMatchObject({ type: "object", required: ["kind", "hasNextPage", "hasPreviousPage"], additionalProperties: false, properties: { kind: { const: "cursor" }, startCursor: { type: "string" }, endCursor: { type: "string" }, hasNextPage: { type: "boolean" }, hasPreviousPage: { type: "boolean" } } })
        const offset = listSchema(document({ cursors: false, exposure }), schemaName)
        expect(offset.properties).toHaveProperty("rowCount")
        expect(offset.required).toEqual(["rows", "page", "pageSize"])
      })
    })
  }

  for (const exposure of ["public", "authenticated"] as const) {
    const schemaName = exposure === "public" ? "pub_articlePublicList" : "pub_articleList"
    it(`documents the total of an offset ${exposure} list: rowCount, rowCountCapped, the no-count page shape and the total parameter`, () => {
      const doc = document({ cursors: false, exposure })
      const page = listSchema(doc, schemaName)
      expect(page.properties.rowCount).toMatchObject({ type: "integer", minimum: 0 })
      expect(page.properties.rowCountCapped).toMatchObject({ type: "boolean" })
      expect(page.properties.pageInfo).toMatchObject({ type: "object", required: ["kind", "hasNextPage", "hasPreviousPage"], additionalProperties: false, properties: { kind: { const: "offset" }, hasNextPage: { type: "boolean" }, hasPreviousPage: { type: "boolean" } } })
      expect(page.required).toEqual(["rows", "page", "pageSize"])
      const total = listParams(doc).find((param) => param.name === "total")!
      expect(total).toMatchObject({ in: "query", required: false, schema: { type: "string", enum: ["exact", "bounded", "none"] } })
      expect(total.description).toContain("never more than the route is configured for")
      const pageParameter = listParams(doc).find((param) => param.name === "page")!
      expect(pageParameter.description).toContain("refused with 400")
      expect(pageParameter.description).toContain("cursor route")
    })

    it(`documents no total parameter on a cursor ${exposure} list`, () => {
      expect(listParams(document({ cursors: true, exposure })).map((param) => param.name)).not.toContain("total")
    })
  }

  it("bounds the public limit by the route's maximum page size and the authenticated one by 100", () => {
    const limit = (exposure: "public" | "authenticated") => listParams(document({ cursors: true, exposure })).find((param) => param.name === "limit")!
    expect(limit("public").schema).toEqual({ type: "integer", minimum: 1, maximum: 5, default: 5 })
    expect(limit("public").description).toContain("at most 5")
    expect(limit("authenticated").schema).toEqual({ type: "integer", minimum: 1, maximum: 100, default: 10 })
  })

  it("documents nothing a public caller could not use: no hidden field in the cursor or sort description", () => {
    const text = JSON.stringify(document({ cursors: true, exposure: "public" }))
    for (const hidden of ["draftNotes", "internalScore"]) expect(text).not.toContain(hidden)
  })
})
