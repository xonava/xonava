import { describe, expect, it } from "vitest"
import { contractSchema as s } from "../../openapi/contractSchema"
import { defineRouteContract } from "../../openapi/routeContract"
import { archive, assignWarehouse, health, warehouseOptions, WAREHOUSE_ID } from "../../openapi/__tests__/contractFixtures"
import { createOperationClient, CrudClientMisuseError, CrudClientTransportError } from "../index"
import { fakeFetch, json } from "./clientFixtures"

const BASE = "https://api.test"
const ID = "00000000-0000-4000-8000-000000000001"
const OUTPUT = { id: ID, warehouseId: WAREHOUSE_ID, version: 2 }
const make = (...responses: Parameters<typeof fakeFetch>) => {
  const fake = fakeFetch(...responses)
  return { fake, client: createOperationClient({ assign: assignWarehouse, options: warehouseOptions, health, archive }, { baseUrl: BASE, fetch: fake.fetch }) }
}

describe("createOperationClient requests", () => {
  it("sends the declared method, path, body and the headers the contract implies", async () => {
    const { fake, client } = make(json(OUTPUT))
    const result = await client.assign({ params: { id: ID }, body: { warehouseId: WAREHOUSE_ID, note: null } }, { version: 1, idempotencyKey: "key-1" })
    const [sent] = fake.requests
    expect(sent!.method).toBe("POST")
    expect(sent!.url).toBe(`${BASE}/orders/${ID}/assign-warehouse`)
    expect(sent!.headers.get("idempotency-key")).toBe("key-1")
    expect(sent!.headers.get("if-match")).toBe('"1"')
    expect(sent!.headers.get("content-type")).toBe("application/json")
    expect(sent!.headers.get("accept")).toBe("application/json")
    expect(JSON.parse(sent!.body!)).toEqual({ warehouseId: WAREHOUSE_ID, note: null })
    expect(result).toMatchObject({ ok: true, outcome: "ok", status: 200, data: OUTPUT, idempotencyKey: "key-1" })
  })

  it("generates an Idempotency-Key when the contract requires one, and the caller's generator wins over a random one", async () => {
    const { fake, client } = make(json(OUTPUT))
    const first = await client.assign({ params: { id: ID }, body: { warehouseId: WAREHOUSE_ID } }, { version: 0 })
    expect(first.idempotencyKey).toMatch(/^[0-9a-f-]{36}$/)
    expect(fake.requests[0]!.headers.get("idempotency-key")).toBe(first.idempotencyKey)
    const own = createOperationClient({ assign: assignWarehouse }, { baseUrl: BASE, fetch: fake.fetch, idempotencyKey: () => "from-options" })
    expect((await own.assign({ params: { id: ID }, body: { warehouseId: WAREHOUSE_ID } }, { version: 0 })).idempotencyKey).toBe("from-options")
  })

  it("sends no Idempotency-Key for a derived policy, even if a default header names one, and reports no key", async () => {
    const fake = fakeFetch(json({ archived: true }, 202))
    const client = createOperationClient({ archive }, { baseUrl: BASE, fetch: fake.fetch, headers: { "Idempotency-Key": "default" } })
    const result = await client.archive({ params: { id: ID } })
    expect(fake.requests[0]!.headers.has("idempotency-key")).toBe(false)
    expect(result).toMatchObject({ ok: true, status: 202 })
    expect(result).not.toHaveProperty("idempotencyKey")
  })

  it("sends a read with its query and no body, content type or write headers", async () => {
    const { fake, client } = make(json({ items: [], truncated: false }))
    await client.options({ query: { limit: 5, q: "north east" } })
    const [sent] = fake.requests
    expect(sent!.method).toBe("GET")
    expect(sent!.url).toBe(`${BASE}/orders/warehouse-options?q=north+east&limit=5`)
    expect(sent!.body).toBeUndefined()
    expect([...sent!.headers.keys()]).toEqual(["accept"])
    await client.options({ query: { limit: 1 } })
    expect(fake.requests[1]!.url).toBe(`${BASE}/orders/warehouse-options?limit=1`)
  })

  it("takes no input argument for a route with no input, and passes the signal and credentials on", async () => {
    const fake = fakeFetch(json({ status: "ok" }))
    const client = createOperationClient({ health }, { baseUrl: `${BASE}/`, fetch: fake.fetch, credentials: "include" })
    const controller = new AbortController()
    expect(await client.health({ signal: controller.signal })).toMatchObject({ ok: true, data: { status: "ok" } })
    expect(fake.requests[0]!.url).toBe(`${BASE}/health`)
    expect(fake.requests[0]!.init.credentials).toBe("include")
    expect(fake.requests[0]!.init.signal).toBe(controller.signal)
    await client.health()
  })

  it("lets the options headers be a function and keeps the client's own headers in front", async () => {
    const fake = fakeFetch(json({ status: "ok" }))
    const client = createOperationClient({ health }, { baseUrl: BASE, fetch: fake.fetch, headers: async () => ({ Authorization: "Bearer t", Accept: "text/plain" }) })
    await client.health()
    expect(fake.requests[0]!.headers.get("authorization")).toBe("Bearer t")
    expect(fake.requests[0]!.headers.get("accept")).toBe("application/json")
  })

  it("encodes a path parameter", async () => {
    const byName = defineRouteContract({ operationId: "x.byName", method: "GET", path: "/things/{name}", params: { name: s.string() }, output: s.object({}) })
    const fake = fakeFetch(json({}))
    await createOperationClient({ byName }, { baseUrl: BASE, fetch: fake.fetch }).byName({ params: { name: "a/b c" } })
    expect(fake.requests[0]!.url).toBe(`${BASE}/things/a%2Fb%20c`)
  })
})

describe("createOperationClient refuses a misused call before sending anything", () => {
  const input = { params: { id: ID }, body: { warehouseId: WAREHOUSE_ID } }
  it.each([
    ["a path parameter that is not a UUID", () => ({ params: { id: "nope" }, body: input.body }), { version: 1 }, "params.id"],
    ["a missing path parameter", () => ({ params: {}, body: input.body }), { version: 1 }, 'the path parameter "id" is required'],
    ["an unknown path parameter", () => ({ params: { id: ID, extra: "1" }, body: input.body }), { version: 1 }, '"extra", which the route does not declare'],
    ["a body with the wrong type", () => ({ params: input.params, body: { warehouseId: 5 } }), { version: 1 }, "body"],
    ["a body with a field the contract does not declare", () => ({ params: input.params, body: { warehouseId: WAREHOUSE_ID, extra: 1 } }), { version: 1 }, 'property "extra" is not allowed'],
    ["a missing body", () => ({ params: input.params }), { version: 1 }, "the body is required"],
    ["an unknown input key", () => ({ ...input, headers: {} }), { version: 1 }, '"headers", which the route does not declare'],
    ["an input that is not an object", () => "x", { version: 1 }, "the input must be an object"],
    ["a missing version", () => input, {}, "version must be a non-negative safe integer"],
    ["a version that is not a number", () => input, { version: "1" }, "version must be a non-negative safe integer"],
    ["a negative version", () => input, { version: -1 }, "version must be a non-negative safe integer"],
    ["a malformed idempotency key", () => input, { version: 1, idempotencyKey: " bad " }, "Idempotency-Key"],
  ])("%s", async (_label, makeInput, options, message) => {
    const { fake, client } = make(json(OUTPUT))
    const call = (client.assign as unknown as (input: unknown, options: unknown) => Promise<unknown>)(makeInput(), options)
    await expect(call).rejects.toBeInstanceOf(CrudClientMisuseError)
    await expect(call).rejects.toThrow(message)
    expect(fake.requests).toHaveLength(0)
  })

  it("refuses a missing required query parameter, a bad query value and a body for a route without one", async () => {
    const { fake, client } = make(json({}))
    await expect((client.options as unknown as (input: unknown) => Promise<unknown>)({ query: { q: "x" } })).rejects.toThrow('the query parameter "limit" is required')
    await expect((client.options as unknown as (input: unknown) => Promise<unknown>)({ query: { limit: 1000 } })).rejects.toThrow("above the maximum")
    await expect((client.options as unknown as (input: unknown) => Promise<unknown>)({ query: { limit: 1 }, body: {} })).rejects.toThrow("the route takes no body")
    await expect((client.options as unknown as (input?: unknown) => Promise<unknown>)()).rejects.toThrow('the query parameter "limit" is required')
    expect(fake.requests).toHaveLength(0)
  })

  it("is not built from a contract it cannot trust, from two contracts with one id, or without a base URL", () => {
    for (const forged of [{ ...health }, JSON.parse(JSON.stringify(health)), {}, null]) {
      expect(() => createOperationClient({ forged: forged as never }, { baseUrl: BASE })).toThrow(CrudClientMisuseError)
    }
    expect(() => createOperationClient({ a: health, b: health }, { baseUrl: BASE })).toThrow('the operation id "shop.health" is used by two contracts')
    expect(() => createOperationClient({ health }, { baseUrl: " " })).toThrow("createOperationClient needs a baseUrl")
    expect(() => createOperationClient({ health }, {} as never)).toThrow("needs a baseUrl")
  })

  it("has a frozen client", () => {
    expect(Object.isFrozen(createOperationClient({ health }, { baseUrl: BASE }))).toBe(true)
  })
})

describe("createOperationClient decodes the document's responses", () => {
  it("returns a declared error as a failure with its code, the retry delay and the request id", async () => {
    const { client } = make(json({ error: "No such order", code: "ORDER_NOT_FOUND" }, 404, { "x-request-id": "req-1" }), json({ error: "Slow down", code: "RATE_LIMIT_EXCEEDED" }, 429, { "retry-after": "7" }))
    const missing = await client.assign({ params: { id: ID }, body: { warehouseId: WAREHOUSE_ID } }, { version: 1 })
    expect(missing).toMatchObject({ ok: false, status: 404, error: { code: "ORDER_NOT_FOUND", message: "No such order" }, requestId: "req-1" })
    expect(missing.idempotencyKey).toMatch(/./)
    const limited = await client.assign({ params: { id: ID }, body: { warehouseId: WAREHOUSE_ID } }, { version: 1 })
    expect(limited).toMatchObject({ ok: false, status: 429, retryAfterSeconds: 7, error: { code: "RATE_LIMIT_EXCEEDED" } })
  })

  it("treats a status or a code the document does not list as UNEXPECTED_RESPONSE, keeping what arrived in details", async () => {
    const { client } = make(
      json({ error: "x", code: "SURPRISE" }, 404),
      json({ error: "x", code: "ORDER_NOT_FOUND" }, 418),
      json({ error: "x", code: "UNAUTHORIZED" }, 401),
      new Response("<html>bad gateway</html>", { status: 502 }),
      new Response(null, { status: 500 }),
    )
    const call = () => client.assign({ params: { id: ID }, body: { warehouseId: WAREHOUSE_ID } }, { version: 1 })
    expect(await call()).toMatchObject({ ok: false, status: 404, error: { code: "UNEXPECTED_RESPONSE", message: "HTTP 404", details: { error: "x", code: "SURPRISE" } } })
    expect(await call()).toMatchObject({ ok: false, status: 418, error: { code: "UNEXPECTED_RESPONSE" } })
    expect(await call()).toMatchObject({ ok: false, status: 401, error: { code: "UNAUTHORIZED" } })
    expect(await call()).toMatchObject({ ok: false, status: 502, error: { code: "UNEXPECTED_RESPONSE", details: "<html>bad gateway</html>" } })
    expect(await call()).toMatchObject({ ok: false, status: 500, error: { code: "UNEXPECTED_RESPONSE", details: undefined } })
  })

  it("does not accept a 401 from a public route: its document lists none", async () => {
    const fake = fakeFetch(json({ error: "x", code: "UNAUTHORIZED" }, 401))
    expect(await createOperationClient({ health }, { baseUrl: BASE, fetch: fake.fetch }).health()).toMatchObject({ ok: false, error: { code: "UNEXPECTED_RESPONSE" } })
  })

  it("treats a success status other than the declared one as unexpected, and an empty or mistyped success body as a transport error", async () => {
    const { client } = make(json({ archived: true }, 200), new Response(null, { status: 202 }), json([], 202), json({ archived: true }, 202))
    expect(await client.archive({ params: { id: ID } })).toMatchObject({ ok: false, status: 200, error: { code: "UNEXPECTED_RESPONSE" } })
    await expect(client.archive({ params: { id: ID } })).rejects.toBeInstanceOf(CrudClientTransportError)
    await expect(client.archive({ params: { id: ID } })).rejects.toThrow("not the expected JSON object")
    expect(await client.archive({ params: { id: ID } })).toMatchObject({ ok: true, status: 202 })
  })

  it("accepts an array and a nullable output as declared", async () => {
    const list = defineRouteContract({ operationId: "x.list", method: "GET", path: "/xs", output: s.array(s.integer()) })
    const maybe = defineRouteContract({ operationId: "x.maybe", method: "GET", path: "/maybe", output: s.object({ a: s.integer() }).nullable() })
    const fake = fakeFetch(json([1, 2]), json({ a: 1 }), json(null), json({}, 200))
    const client = createOperationClient({ list, maybe }, { baseUrl: BASE, fetch: fake.fetch })
    expect(await client.list()).toMatchObject({ ok: true, data: [1, 2] })
    expect(await client.maybe()).toMatchObject({ ok: true, data: { a: 1 } })
    expect(await client.maybe()).toMatchObject({ ok: true, data: null })
    const arrayWithObject = fakeFetch(json({ not: "an array" }))
    await expect(createOperationClient({ list }, { baseUrl: BASE, fetch: arrayWithObject.fetch }).list()).rejects.toBeInstanceOf(CrudClientTransportError)
  })

  it("throws a transport error that carries the key when the request does not complete, so the retry replays it", async () => {
    const failing = createOperationClient({ assign: assignWarehouse }, { baseUrl: BASE, fetch: () => Promise.reject(new Error("socket hang up")) })
    const error = await failing.assign({ params: { id: ID }, body: { warehouseId: WAREHOUSE_ID } }, { version: 1 }).catch((caught: unknown) => caught)
    expect(error).toBeInstanceOf(CrudClientTransportError)
    expect((error as CrudClientTransportError).idempotencyKey).toMatch(/./)
    expect((error as CrudClientTransportError).message).toContain("POST /orders/")
  })
})
