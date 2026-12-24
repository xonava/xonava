import { describe, expect, expectTypeOf, it } from "vitest"
import { ConfigurationError } from "@xonava/core/domain"
import { contractSchema as s } from "../contractSchema"
import { defineRouteContract, isRouteContract, pathTemplateNames, routeErrorContext, type RouteBody, type RouteCodes, type RouteOutput, type RouteParams, type RouteQuery } from "../routeContract"
import { archive, assignWarehouse, health, warehouseOptions } from "./contractFixtures"

const base = { operationId: "shop.op", method: "GET", path: "/things", output: s.object({}) } as const
const define = (overrides: Record<string, unknown>) => defineRouteContract({ ...base, ...overrides } as never)

describe("defineRouteContract", () => {
  it("normalizes a declaration into a frozen contract with the defaults spelled out", () => {
    expect(isRouteContract(health)).toBe(true)
    expect(Object.isFrozen(health)).toBe(true)
    expect(health).toMatchObject({ method: "GET", successStatus: 200, exposure: "public", idempotency: undefined, versioned: false, rateLimited: false, csrf: false, tags: [], errors: {}, examples: [] })
    expect(assignWarehouse).toMatchObject({ idempotency: "required", versioned: true, csrf: true, errors: { "400": ["WAREHOUSE_INACTIVE"], "404": ["ORDER_NOT_FOUND"] }, tags: ["order"] })
    expect(define({}).csrf).toBe(false)
    expect(define({ method: "POST", idempotency: "forbidden" }).csrf).toBe(true)
    expect(define({ method: "POST", idempotency: "forbidden", exposure: "public" }).csrf).toBe(false)
    expect(define({ method: "POST", idempotency: "forbidden", csrf: false }).csrf).toBe(false)
  })

  it("detaches its examples from the object the caller passed", () => {
    const response = { id: "a" }
    const contract = define({ examples: [{ name: "one", response }] })
    response.id = "changed"
    expect(contract.examples[0]!.response).toEqual({ id: "a" })
    expect(Object.isFrozen(contract.examples[0])).toBe(true)
  })

  it("is only what defineRouteContract made: a spread copy, a JSON round trip and a cast are not contracts", () => {
    expect(isRouteContract({ ...assignWarehouse })).toBe(false)
    expect(isRouteContract(JSON.parse(JSON.stringify(assignWarehouse)))).toBe(false)
    expect(isRouteContract(structuredClone({ operationId: "x" }))).toBe(false)
    expect(isRouteContract(Object.create(assignWarehouse))).toBe(false)
    expect(isRouteContract(null)).toBe(false)
    expect(isRouteContract("shop.op")).toBe(false)
  })

  it.each([
    ["an operationId with a space", { operationId: "shop op" }, "operationId"],
    ["an empty operationId", { operationId: "" }, "operationId"],
    ["an unknown method", { method: "HEAD" }, "method must be one of"],
    ["a path without a leading slash", { path: "things" }, "must start with"],
    ["a path ending in a slash", { path: "/things/" }, "not end with"],
    ["the root path", { path: "/" }, "at least one segment"],
    ["a path segment with a query", { path: "/things?x=1" }, 'has the segment "things?x=1"'],
    ["a dot segment", { path: "/a/../b" }, 'has the segment ".."'],
    ["a parameter that is not an identifier", { path: "/a/{1x}", params: { "1x": s.uuid() } }, "not an identifier"],
    ["a parameter named twice", { path: "/a/{id}/{id}", params: { id: s.uuid() } }, 'names the parameter "id" twice'],
    ["a path parameter that params does not declare", { path: "/a/{id}" }, "params does not declare it"],
    ["a param the path does not name", { params: { id: s.uuid() } }, "does not name"],
    ["a path parameter that is also a query parameter", { path: "/a/{id}", params: { id: s.uuid() }, query: { id: s.uuid() } }, "both a path and a query"],
    ["an optional path parameter", { path: "/a/{id}", params: { id: s.uuid().optional() } }, "cannot be optional"],
    ["a nullable query parameter", { query: { q: s.string().nullable() } }, "cannot be nullable"],
    ["an object query parameter", { query: { q: s.object({}) } }, "must be a scalar"],
    ["a json query parameter", { query: { q: s.json() } }, "must be a scalar"],
    ["a query parameter that is not a schema", { query: { q: { type: "string" } } }, "made with contractSchema"],
    ["a body on a GET", { body: s.object({}) }, "takes no request body"],
    ["a body on a DELETE", { method: "DELETE", idempotency: "forbidden", body: s.object({}) }, "takes no request body"],
    ["a body that is not an object", { method: "POST", idempotency: "forbidden", body: s.array(s.string()) }, "must be an object schema"],
    ["a nullable body", { method: "POST", idempotency: "forbidden", body: s.object({}).nullable() }, "must be an object schema"],
    ["an output that is not a schema", { output: {} }, "output must be a schema"],
    ["an optional output", { output: s.object({}).optional() }, "output must be a schema"],
    ["a success status of 204 with a body", { successStatus: 204 }, "a 204 has no body"],
    ["a success status that is not one", { successStatus: 203 }, "200, 201, 202 or 204"],
    ["a write without an idempotency policy", { method: "POST" }, "declare idempotency"],
    ["an idempotency policy on a GET", { idempotency: "required" }, "declares no idempotency"],
    ["an unknown idempotency policy", { method: "POST", idempotency: "sometimes" }, "idempotency must be one of"],
    ["a versioned read", { versioned: true }, "only a write can require If-Match"],
    ["a versioned that is not a boolean", { versioned: "yes" }, "versioned must be a boolean"],
    ["an unknown exposure", { exposure: "internal" }, 'exposure must be "authenticated" or "public"'],
    ["an error on a success status", { errors: { 200: ["OK_CODE"] } }, "an error status is 400 to 599"],
    ["an error status above 599", { errors: { 600: ["TOO_HIGH"] } }, "an error status is 400 to 599"],
    ["an error status that is not a number", { errors: { teapot: ["TEAPOT"] } }, "an error status is 400 to 599"],
    ["an empty code list", { errors: { 404: [] } }, "at least one code"],
    ["a lower-case code", { errors: { 404: ["not_found"] } }, "a code matches"],
    ["a code that is too short", { errors: { 404: ["NF"] } }, "a code matches"],
    ["a blank summary", { summary: " " }, "summary must be a non-empty string"],
    ["a blank tag", { tags: [" "] }, "tags must be non-empty"],
    ["an unnamed example", { examples: [{ response: {} }] }, "needs a name"],
    ["an example with a bad name", { examples: [{ name: "a b", response: {} }] }, "needs a name"],
    ["an example with nothing in it", { examples: [{ name: "a" }] }, "needs a request, a response or both"],
    ["a repeated example name", { examples: [{ name: "a", response: {} }, { name: "a", response: {} }] }, "used twice"],
    ["an example with an unknown property", { examples: [{ name: "a", response: {}, status: 200 }] }, 'unknown property "status"'],
    ["an example request with an unknown property", { examples: [{ name: "a", request: { headers: {} } }] }, 'unknown property "headers"'],
    ["an example that is not JSON", { examples: [{ name: "a", response: { at: new Date() } }] }, "not plain JSON"],
    ["an example with an undefined member", { examples: [{ name: "a", response: { at: undefined } }] }, "not plain JSON"],
    ["an example with a non-finite number", { examples: [{ name: "a", response: { n: Number.POSITIVE_INFINITY } }] }, "not finite"],
    ["too many examples", { examples: Array.from({ length: 33 }, (_, index) => ({ name: `e${String(index)}`, response: {} })) }, "at most 32"],
  ])("refuses %s", (_label, overrides, message) => {
    expect(() => define(overrides)).toThrow(ConfigurationError)
    expect(() => define(overrides)).toThrow(message)
  })

  it("refuses a declaration that is not an object", () => {
    expect(() => defineRouteContract(null as never)).toThrow("must be an object")
  })

  it("names the contract in each message", () => {
    expect(() => define({ method: "POST" })).toThrow('Route contract "shop.op":')
  })

  it("lists the {name} segments of a path in order", () => {
    expect(pathTemplateNames("x", "/a/{b}/c/{d}")).toEqual(["b", "d"])
    expect(pathTemplateNames("x", "/a/b")).toEqual([])
  })
})

describe("what a contract implies about its errors", () => {
  it("derives the framework statuses from what the contract declares", () => {
    expect(routeErrorContext(assignWarehouse)).toEqual({ authenticated: true, hasInput: true, hasBody: true, idempotencyRequired: true, versioned: true, rateLimited: true, declared: { "400": ["WAREHOUSE_INACTIVE"], "404": ["ORDER_NOT_FOUND"] } })
    expect(routeErrorContext(health)).toEqual({ authenticated: false, hasInput: false, hasBody: false, idempotencyRequired: false, versioned: false, rateLimited: false, declared: {} })
    expect(routeErrorContext(archive).idempotencyRequired).toBe(false)
  })
})

describe("what a contract's types say", () => {
  it("carries the input, output and declared codes for the client", () => {
    expectTypeOf<RouteParams<typeof assignWarehouse>>().toEqualTypeOf<{ id: string }>()
    expectTypeOf<RouteBody<typeof assignWarehouse>>().toEqualTypeOf<{ warehouseId: string; note?: string | null }>()
    expectTypeOf<RouteOutput<typeof assignWarehouse>>().toEqualTypeOf<{ id: string; warehouseId: string; version: number }>()
    expectTypeOf<RouteCodes<typeof assignWarehouse>>().toEqualTypeOf<"ORDER_NOT_FOUND" | "WAREHOUSE_INACTIVE">()
    expectTypeOf<RouteQuery<typeof warehouseOptions>>().toEqualTypeOf<{ limit: number; q?: string }>()
    expectTypeOf<RouteCodes<typeof health>>().toBeNever()
    expectTypeOf<RouteBody<typeof health>>().toBeNever()
  })
})
