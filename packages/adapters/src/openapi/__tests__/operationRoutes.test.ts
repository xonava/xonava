import { describe, expect, it } from "vitest"
import { ConfigurationError } from "@xonava/core/domain"
import { contractSchema as s } from "../contractSchema"
import { generateOpenApiDocument } from "../generateOpenApiDocument"
import { defineRouteContract } from "../routeContract"
import type { OpenApiDocument, OpenApiJsonObject, OpenApiOperationInput } from "../types"
import { archive, assignWarehouse, health, WAREHOUSE_ID, warehouseOptions } from "./contractFixtures"
import { OPTIONS, resource } from "./openapiFixtures"

const ID = "00000000-0000-4000-8000-000000000001"
const gen = (operations: readonly OpenApiOperationInput[], resources: ReturnType<typeof resource>[] = [], options = OPTIONS): OpenApiDocument => generateOpenApiDocument({ resources, operations }, options)
const op = (document: OpenApiDocument, path: string, method: string): OpenApiJsonObject => document.paths[path]![method]!
const params = (operation: OpenApiJsonObject) => operation.parameters as Array<{ name: string; in: string; required: boolean; schema: OpenApiJsonObject; examples?: unknown; "x-xonava-missing-response"?: unknown }>
const binding = (over: Partial<{ routeKey: string; transport: string; method: string; pathTemplate: string; exposure: string }> = {}) => ({ routeKey: "orders.assignWarehouse", transport: "http", method: "POST", pathTemplate: "/orders/:id/assign-warehouse", exposure: "authenticated", ...over })

describe("a declared route in the document", () => {
  const document = gen([assignWarehouse, warehouseOptions, health, archive], [resource()])

  it("sits beside the CRUD routes, with its path, method and operation id", () => {
    expect(Object.keys(document.paths).sort()).toEqual(["/health", "/orders", "/orders/warehouse-options", "/orders/{id}", "/orders/{id}/archive", "/orders/{id}/assign-warehouse"])
    expect(op(document, "/orders/{id}/assign-warehouse", "post")).toMatchObject({ operationId: "shop.orders.assignWarehouse", summary: "Assign a warehouse to an order", tags: ["order"], "x-xonava-route": "orders.assignWarehouse" })
    expect(op(document, "/orders/warehouse-options", "get").operationId).toBe("shop.orders.warehouseOptions")
    expect((document as unknown as { tags: unknown }).tags).toEqual([{ name: "order" }])
  })

  it("describes the parameters from the contract: path, query and the headers its idempotency and version imply", () => {
    const parameters = params(op(document, "/orders/{id}/assign-warehouse", "post"))
    expect(parameters.map((parameter) => `${parameter.in}:${parameter.name}:${String(parameter.required)}`)).toEqual(["path:id:true", "header:Idempotency-Key:true", "header:If-Match:true"])
    expect(parameters.find((parameter) => parameter.name === "If-Match")!["x-xonava-missing-response"]).toEqual({ status: 428, code: "PRECONDITION_REQUIRED" })
    expect(parameters.find((parameter) => parameter.name === "Idempotency-Key")!["x-xonava-missing-response"]).toEqual({ status: 400, code: "REQUIRED_HEADER_MISSING" })
    const query = params(op(document, "/orders/warehouse-options", "get"))
    expect(query.map((parameter) => `${parameter.name}:${String(parameter.required)}`)).toEqual(["limit:true", "q:false"])
    expect(query[0]!["x-xonava-missing-response"]).toEqual({ status: 400, code: "VALIDATION_ERROR" })
    expect(query[0]!.schema).toEqual({ type: "integer", minimum: 1, maximum: 100 })
    expect(query[1]).not.toHaveProperty("x-xonava-missing-response")
  })

  it("documents no Idempotency-Key for a derived key and none for a read", () => {
    expect(params(op(document, "/orders/{id}/archive", "post")).map((parameter) => parameter.name)).toEqual(["id"])
    expect(params(op(document, "/health", "get"))).toEqual([])
  })

  it("has the request body, the success response and the error responses of the contract", () => {
    const operation = op(document, "/orders/{id}/assign-warehouse", "post")
    expect((operation.requestBody as { content: { "application/json": { schema: unknown } } }).content["application/json"].schema).toEqual({
      type: "object", required: ["warehouseId"], additionalProperties: false,
      properties: { note: { type: ["string", "null"], maxLength: 200 }, warehouseId: { type: "string", format: "uuid" } },
    })
    expect(Object.keys(operation.responses as object)).toEqual(["200", "400", "401", "403", "404", "409", "413", "415", "428", "429", "500", "503", "504"])
    expect((operation.responses as Record<string, unknown>)["200"]).toMatchObject({ content: { "application/json": { schema: { required: ["id", "version", "warehouseId"] } } } })
    expect(op(document, "/orders/{id}/archive", "post").responses).toHaveProperty("202")
  })

  it("shares a response with a CRUD route when the status and codes are the same, and names any other combination after them", () => {
    const responses = (operation: OpenApiJsonObject) => operation.responses as Record<string, { $ref: string }>
    expect(responses(op(document, "/orders/{id}/assign-warehouse", "post"))["401"]!.$ref).toBe("#/components/responses/Unauthorized")
    expect(responses(op(document, "/orders/{id}/assign-warehouse", "post"))["409"]!.$ref).toBe("#/components/responses/VersionConflict")
    expect(responses(op(document, "/orders/{id}/assign-warehouse", "post"))["404"]!.$ref).toBe("#/components/responses/Error404_ORDER_NOT_FOUND")
    expect(responses(op(document, "/orders/{id}/assign-warehouse", "post"))["400"]!.$ref).toBe("#/components/responses/Error400_BAD_REQUEST_INVALID_JSON_REQUIRED_HEADER_MISSING_VALIDATION_ERROR_WAREHOUSE_INACTIVE")
    const component = document.components.responses!.Error404_ORDER_NOT_FOUND as { content: { "application/json": { schema: { allOf: Array<{ properties?: { code: { enum: string[] } } }> } } } }
    expect(component.content["application/json"].schema.allOf[1]!.properties!.code.enum).toEqual(["ORDER_NOT_FOUND"])
    expect(document.components.responses!.Error429_RATE_LIMIT_EXCEEDED).toBeUndefined()
    expect(document.components.responses!.TooManyRequests).toMatchObject({ headers: { "Retry-After": { required: false } } })
  })

  it("documents a public route without a security requirement and without 401 or 403", () => {
    const operation = op(document, "/health", "get")
    expect(operation.security).toEqual([])
    expect(Object.keys(operation.responses as object)).toEqual(["200", "500", "503", "504"])
    expect(op(document, "/orders/warehouse-options", "get").security).toEqual([{ session: [] }])
  })

  it("notes the CSRF requirement of an authenticated write in its description", () => {
    expect(op(document, "/orders/{id}/assign-warehouse", "post").description).toContain("CSRF")
    expect(op(document, "/orders/warehouse-options", "get")).not.toHaveProperty("description")
  })

  it("is the same document whatever order the routes were given in", () => {
    const forward = JSON.stringify(gen([assignWarehouse, warehouseOptions, health, archive]))
    expect(JSON.stringify(gen([archive, health, warehouseOptions, assignWarehouse]))).toBe(forward)
    expect(JSON.stringify(gen([assignWarehouse, warehouseOptions, health, archive]))).toBe(forward)
  })

  it("is additive: a document of CRUD routes alone is unchanged by the option being absent or empty", () => {
    const alone = generateOpenApiDocument({ resources: [resource()] }, OPTIONS)
    expect(JSON.stringify(generateOpenApiDocument({ resources: [resource()], operations: [] }, OPTIONS))).toBe(JSON.stringify(alone))
  })

  it("documents only public routes without a security scheme", () => {
    const only = generateOpenApiDocument({ resources: [], operations: [health] }, { title: "t", version: "1" })
    expect(Object.keys(only.paths)).toEqual(["/health"])
    expect(only.components).not.toHaveProperty("securitySchemes")
  })

  it("emits examples as media-type and parameter examples", () => {
    const operation = op(document, "/orders/{id}/assign-warehouse", "post")
    expect((operation.requestBody as { content: Record<string, { examples: unknown }> }).content["application/json"]!.examples).toEqual({ assign: { summary: "Assign", value: { warehouseId: WAREHOUSE_ID } } })
    expect((operation.responses as Record<string, { content: Record<string, { examples: unknown }> }>)["200"]!.content["application/json"]!.examples).toEqual({ assign: { summary: "Assign", value: { id: ID, warehouseId: WAREHOUSE_ID, version: 2 } } })
    expect(params(operation).find((parameter) => parameter.name === "id")!.examples).toEqual({ assign: { summary: "Assign", value: ID } })
    expect(params(op(document, "/orders/warehouse-options", "get")).find((parameter) => parameter.name === "limit")!.examples).toEqual({ first: { value: 5 } })
  })
})

describe("a declared route fails closed like the CRUD routes do", () => {
  it("refuses an operation id used twice, by two contracts or by a CRUD route", () => {
    const sameId = defineRouteContract({ operationId: "shop.orders.assignWarehouse", method: "GET", path: "/elsewhere", output: s.object({}) })
    expect(() => gen([assignWarehouse, sameId])).toThrow('Route contract "shop.orders.assignWarehouse": the operation id is used by two routes.')
    expect(() => gen([assignWarehouse, assignWarehouse])).toThrow("Two routes answer POST /orders/{id}/assign-warehouse.")
    const clash = defineRouteContract({ operationId: "shop.orders.list", method: "GET", path: "/other", output: s.object({}) })
    expect(() => gen([clash], [resource()])).toThrow(/shop\.orders\.list/)
  })

  it("refuses two routes that answer the same method and path, even when a path parameter is named differently", () => {
    const sameRoute = defineRouteContract({ operationId: "shop.other", method: "GET", path: "/orders/warehouse-options", output: s.object({}) })
    expect(() => gen([warehouseOptions, sameRoute])).toThrow("Two routes answer GET /orders/warehouse-options")
    const byName = defineRouteContract({ operationId: "shop.byName", method: "PATCH", path: "/orders/{orderId}", params: { orderId: s.uuid() }, output: s.object({}), idempotency: "required" })
    expect(() => gen([byName], [resource()])).toThrow("differ only in the name of a path parameter")
    expect(() => gen([defineRouteContract({ operationId: "shop.get", method: "GET", path: "/orders/{orderId}", params: { orderId: s.uuid() }, output: s.object({}) })], [resource()])).toThrow("differ only in the name")
  })

  it("accepts a different method on a CRUD path", () => {
    const put = defineRouteContract({ operationId: "shop.replace", method: "PUT", path: "/orders/{id}", params: { id: s.uuid() }, output: s.object({}), idempotency: "required" })
    expect(op(gen([put], [resource()]), "/orders/{id}", "put").operationId).toBe("shop.replace")
  })

  it("needs a declared security scheme for an authenticated route", () => {
    expect(() => generateOpenApiDocument({ resources: [], operations: [warehouseOptions] }, { title: "t", version: "1" })).toThrow("options.securitySchemes must declare how a caller authenticates")
    expect(() => gen([warehouseOptions], [], { ...OPTIONS, security: [{ unknown: [] }] })).toThrow('names "unknown", which options.securitySchemes does not declare')
  })

  it("refuses anything that is not a contract made by defineRouteContract", () => {
    for (const forged of [{ ...warehouseOptions }, JSON.parse(JSON.stringify(warehouseOptions)), { operationId: "x" }, null, "shop.op", { contract: { ...warehouseOptions } }, { contract: undefined }]) {
      expect(() => gen([forged as never])).toThrow("must be a route contract made by defineRouteContract")
    }
  })

  it("holds a route binding to the contract: transport, method, path, exposure and key", () => {
    expect(op(gen([{ contract: assignWarehouse, binding: binding() }]), "/orders/{id}/assign-warehouse", "post")["x-xonava-route"]).toBe("orders.assignWarehouse")
    expect(op(gen([{ contract: archive, binding: binding({ routeKey: "orders.archive", pathTemplate: "/orders/:id/archive" }) }]), "/orders/{id}/archive", "post")["x-xonava-route"]).toBe("orders.archive")
    expect(() => gen([{ contract: assignWarehouse, binding: binding({ transport: "queue" }) }])).toThrow("is not an HTTP route")
    expect(() => gen([{ contract: assignWarehouse, binding: binding({ method: "PUT" }) }])).toThrow("uses PUT, but the contract declares POST")
    expect(() => gen([{ contract: assignWarehouse, binding: binding({ pathTemplate: "/orders/:id/assign" }) }])).toThrow('serves "/orders/:id/assign", but the contract declares')
    expect(() => gen([{ contract: assignWarehouse, binding: binding({ exposure: "public" }) }])).toThrow("is public, but the contract declares authenticated")
    expect(() => gen([{ contract: assignWarehouse, binding: binding({ routeKey: "orders.other" }) }])).toThrow('routeKey "orders.assignWarehouse" is not the key of its route binding')
  })
})

describe("examples are checked against their schemas when the document is generated", () => {
  const withExample = (example: Record<string, unknown>) => defineRouteContract({
    operationId: "shop.example", method: "POST", path: "/things/{id}", params: { id: s.uuid() }, query: { n: s.integer({ minimum: 0 }).optional() },
    body: s.object({ name: s.string() }), output: s.object({ ok: s.boolean() }), idempotency: "forbidden", examples: [{ name: "e", ...example }],
  } as never)

  it("accepts examples that match", () => {
    expect(() => gen([withExample({ request: { params: { id: ID }, query: { n: 3 }, body: { name: "x" } }, response: { ok: true } })])).not.toThrow()
  })

  it.each([
    ["a response with a field the output does not declare", { response: { ok: true, extra: 1 } }, 'property "extra" is not allowed'],
    ["a response of the wrong type", { response: { ok: "yes" } }, "expected boolean"],
    ["a response without a required field", { response: {} }, 'missing required property "ok"'],
    ["a body with the wrong type", { request: { body: { name: 5 } } }, "expected string"],
    ["a body with an unknown field", { request: { body: { name: "x", other: 1 } } }, 'property "other" is not allowed'],
    ["a path parameter that is not a UUID", { request: { params: { id: "nope" } } }, "not a UUID"],
    ["a query value below its minimum", { request: { query: { n: -1 } } }, "below the minimum"],
    ["a parameter the contract does not declare", { request: { query: { m: 1 } } }, 'names "m", which the contract does not declare'],
    ["a path parameter the contract does not declare", { request: { params: { other: ID } } }, 'names "other"'],
  ])("fails generation for %s", (_label, example, message) => {
    expect(() => gen([withExample(example)])).toThrow(ConfigurationError)
    expect(() => gen([withExample(example)])).toThrow(message)
    expect(() => gen([withExample(example)])).toThrow('example "e"')
  })

  it("fails generation for a body example on a route without a body", () => {
    const noBody = defineRouteContract({ operationId: "shop.nobody", method: "GET", path: "/x", output: s.object({}), examples: [{ name: "e", request: { body: {} } }] })
    expect(() => gen([noBody])).toThrow("the contract takes no body")
  })
})

describe("examples of a CRUD resource", () => {
  const record = { id: ID, name: "n", quantity: 2, version: 1 }
  const sets = { record: { first: record }, create: { basic: { name: "n", quantity: 2, active: true, placedAt: "2026-01-01T00:00:00Z", price: "1.50", status: "open", score: 1 } }, update: { rename: { name: "m" } } }

  it("emits them as media-type examples on the routes they illustrate", () => {
    const document = generateOpenApiDocument({ resources: [resource({ examples: sets })] }, OPTIONS)
    const content = (operation: OpenApiJsonObject, status?: string) => status === undefined
      ? (operation.requestBody as { content: Record<string, { examples?: unknown }> }).content["application/json"]!
      : (operation.responses as Record<string, { content: Record<string, { examples?: unknown }> }>)[status]!.content["application/json"]!
    expect(content(op(document, "/orders/{id}", "get"), "200").examples).toEqual({ first: { value: record } })
    expect(content(op(document, "/orders", "post"), "201").examples).toEqual({ first: { value: record } })
    expect(content(op(document, "/orders/{id}", "patch"), "200").examples).toEqual({ first: { value: record } })
    expect(content(op(document, "/orders", "post")).examples).toEqual({ basic: { value: sets.create.basic } })
    expect(content(op(document, "/orders/{id}", "patch")).examples).toEqual({ rename: { value: { name: "m" } } })
    expect(content(op(document, "/orders", "get"), "200").examples).toBeUndefined()
  })

  it("fails generation for an example that does not match the record, create or update schema", () => {
    expect(() => generateOpenApiDocument({ resources: [resource({ examples: { record: { bad: { ...record, quantity: "many" } } } })] }, OPTIONS)).toThrow('example "bad" of record does not match the order schema')
    expect(() => generateOpenApiDocument({ resources: [resource({ examples: { record: { bad: { ...record, unknown: 1 } } } })] }, OPTIONS)).toThrow('property "unknown" is not allowed')
    expect(() => generateOpenApiDocument({ resources: [resource({ examples: { create: { bad: { name: "n" } } } })] }, OPTIONS)).toThrow("of create does not match the orderCreateInput schema")
    expect(() => generateOpenApiDocument({ resources: [resource({ examples: { create: { bad: { ...sets.create.basic, id: ID } } } })] }, OPTIONS)).toThrow('property "id" is not allowed')
    expect(() => generateOpenApiDocument({ resources: [resource({ examples: { update: { bad: { version: 3 } } } })] }, OPTIONS)).toThrow("of update does not match")
  })

  it("fails generation for an example of a route the entity disables, an unknown key and a bad name", () => {
    const readOnly = resource({ input: { routes: { create: false, update: false, delete: false } } })
    const bindingsOnly = { ...readOnly, routeBindings: { list: readOnly.routeBindings.list!, detail: readOnly.routeBindings.detail! } }
    expect(() => generateOpenApiDocument({ resources: [{ ...bindingsOnly, examples: { create: { a: sets.create.basic } } }] }, OPTIONS)).toThrow("the entity disables the route it illustrates")
    expect(() => generateOpenApiDocument({ resources: [resource({ examples: { other: {} } as never })] }, OPTIONS)).toThrow('unknown key "other"')
    expect(() => generateOpenApiDocument({ resources: [resource({ examples: { record: { "a b": record } } })] }, OPTIONS)).toThrow('example name "a b"')
  })

  it("emits nothing for an empty example set", () => {
    const document = generateOpenApiDocument({ resources: [resource({ examples: { record: {}, create: {} } })] }, OPTIONS)
    expect(JSON.stringify(document)).toBe(JSON.stringify(generateOpenApiDocument({ resources: [resource()] }, OPTIONS)))
  })
})
