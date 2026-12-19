import { describe, expect, it } from "vitest"
import type { EntityReadConsistencyConfig } from "@xonava/core/entity"
import { generateOpenApiDocument } from "../generateOpenApiDocument"
import type { OpenApiDocument, OpenApiJsonObject } from "../types"
import { compiled, OPTIONS, resource } from "./openapiFixtures"

const gen = (readConsistency?: EntityReadConsistencyConfig): OpenApiDocument =>
  generateOpenApiDocument(compiled(resource({ input: readConsistency ? { readConsistency } : {} })), OPTIONS)
const operation = (document: OpenApiDocument, path: string, method: string): OpenApiJsonObject => document.paths[path]![method]!
const params = (document: OpenApiDocument, path: string) => operation(document, path, "get").parameters as Array<{ name: string; schema: OpenApiJsonObject; description: string }>
const named = (document: OpenApiDocument, path: string, name: string) => params(document, path).find((entry) => entry.name === name)
const headers = (document: OpenApiDocument, path: string) => Object.keys((operation(document, path, "get").responses as Record<string, { headers: object }>)["200"]!.headers)
const responses = (document: OpenApiDocument) => document.components.responses as Record<string, { content: { "application/json": { schema: { allOf: Array<{ properties?: { code: { enum: string[] } } }> } } }; headers: Record<string, { required: boolean }> }>

const BOUNDED: EntityReadConsistencyConfig = { list: { allow: ["strong", "bounded-stale"], minLagMs: 1500 }, detail: { allow: ["eventual", "bounded-stale"], minLagMs: 200, fallbackToPrimary: true } }

describe("consistency parameters", () => {
  it("documents the three original classes on both routes by default, and no bound", () => {
    const document = gen()
    for (const path of ["/orders", "/orders/{id}"]) {
      expect(named(document, path, "consistency")).toMatchObject({ in: "query", required: false, schema: { type: "string", enum: ["eventual", "session", "strong"] } })
      expect(named(document, path, "maxLagMs")).toBeUndefined()
    }
  })

  it("documents each route's own allowlist, with the bound and its floor, sorted by name", () => {
    const document = gen(BOUNDED)
    expect(named(document, "/orders", "consistency")!.schema).toEqual({ type: "string", enum: ["bounded-stale", "strong"] })
    expect(named(document, "/orders/{id}", "consistency")!.schema).toEqual({ type: "string", enum: ["bounded-stale", "eventual"] })
    expect(named(document, "/orders", "maxLagMs")).toMatchObject({ in: "query", required: false, schema: { type: "integer", minimum: 1500, maximum: 7 * 24 * 60 * 60 * 1000 } })
    expect(named(document, "/orders/{id}", "maxLagMs")).toMatchObject({ schema: { type: "integer", minimum: 200, maximum: 7 * 24 * 60 * 60 * 1000 } })
    expect(params(document, "/orders").map((entry) => entry.name)).toEqual(["consistency", "fields", "filters", "maxLagMs", "page", "pageSize", "sorting", "total"])
    expect(params(document, "/orders/{id}").map((entry) => entry.name)).toEqual(["id", "consistency", "maxLagMs"])
  })

  it("never documents transaction or a way to ask for the fallback", () => {
    const text = JSON.stringify(gen(BOUNDED))
    expect(text).not.toContain("\"transaction\"")
    expect(text).not.toContain("fallbackToPrimary")
  })

  it("says in the bound's description whether the route falls back, without offering the choice", () => {
    const document = gen(BOUNDED)
    expect(named(document, "/orders", "maxLagMs")!.description).toContain("refused with 503")
    expect(named(document, "/orders/{id}", "maxLagMs")!.description).toContain("the primary serves the read")
  })

  it("documents nothing for a route that accepts no class", () => {
    const document = gen({ list: { allow: [] } })
    expect(named(document, "/orders", "consistency")).toBeUndefined()
    expect(named(document, "/orders", "maxLagMs")).toBeUndefined()
    expect(named(document, "/orders/{id}", "consistency")).toBeDefined()
  })

  it("is deterministic and does not depend on the order the allowlist was written in", () => {
    const a = JSON.stringify(gen({ list: { allow: ["bounded-stale", "strong", "eventual"], minLagMs: 10 } }))
    const b = JSON.stringify(gen({ list: { allow: ["eventual", "strong", "bounded-stale"], minLagMs: 10 } }))
    expect(a).toBe(b)
  })
})

describe("what a read reports and how it can be refused", () => {
  it("documents the source headers on a list and detail success only, as optional", () => {
    const document = gen()
    for (const path of ["/orders", "/orders/{id}"]) expect(headers(document, path)).toEqual(expect.arrayContaining(["x-xonava-read-source", "x-xonava-read-lag-ms", "x-xonava-read-fallback"]))
    const success = (operation(document, "/orders", "get").responses as Record<string, { headers: Record<string, { required: boolean; schema: object }> }>)["200"]!
    for (const name of ["x-xonava-read-source", "x-xonava-read-lag-ms", "x-xonava-read-fallback"]) expect(success.headers[name]!.required).toBe(false)
    expect(success.headers["x-xonava-read-source"]!.schema).toEqual({ type: "string", enum: ["primary", "replica"] })
    expect(Object.keys((operation(document, "/orders", "post").responses as Record<string, { headers: object }>)["201"]!.headers)).toEqual(["x-correlation-id", "x-request-id"])
  })

  it("documents the lag refusal as a retryable 503 only on the routes that accept bounded-stale", () => {
    const document = gen(BOUNDED)
    const refs = (path: string, method: string) => (operation(document, path, method).responses as Record<string, { $ref: string }>)["503"]!.$ref
    expect(refs("/orders", "get")).toBe("#/components/responses/ReadServiceUnavailable")
    expect(refs("/orders/{id}", "get")).toBe("#/components/responses/ReadServiceUnavailable")
    expect(refs("/orders", "post")).toBe("#/components/responses/ServiceUnavailable")
    const shape = responses(document).ReadServiceUnavailable!
    expect(shape.content["application/json"].schema.allOf[1]!.properties!.code.enum).toEqual(["CANCELLED", "READ_LAG_EXCEEDED", "READ_LAG_UNKNOWN", "SERVICE_UNAVAILABLE"])
    expect(shape.headers["Retry-After"]!.required).toBe(true)
    const plain = gen()
    expect((operation(plain, "/orders", "get").responses as Record<string, { $ref: string }>)["503"]!.$ref).toBe("#/components/responses/ServiceUnavailable")
    expect(responses(plain).ReadServiceUnavailable).toBeUndefined()
  })

  it("documents the lag refusal on a route that accepts bounded-stale even when its sibling does not", () => {
    const document = gen({ detail: { allow: ["bounded-stale"], minLagMs: 0 } })
    expect((operation(document, "/orders", "get").responses as Record<string, { $ref: string }>)["503"]!.$ref).toBe("#/components/responses/ServiceUnavailable")
    expect((operation(document, "/orders/{id}", "get").responses as Record<string, { $ref: string }>)["503"]!.$ref).toBe("#/components/responses/ReadServiceUnavailable")
  })
})
