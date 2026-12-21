import { afterEach, describe, expect, it, vi } from "vitest"
import { ConfigurationError } from "@xonava/core/domain"
import { buildCrudClientWithPolicy } from "../createCrudClient"
import type { CrudRelationOne } from "../index"
import { CrudClientMisuseError, CrudClientTransportError, createCrudClient, describeCrudClient, serializeListQuery } from "../index"
import { ID, fakeFetch, json, orderResource, type OrderRow } from "./clientFixtures"

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/
const BASE = "https://api.test"
const record = { id: ID, name: "first", quantity: 3, note: null, version: 1 }

function setup(...responses: Parameters<typeof fakeFetch>) {
  const fake = fakeFetch(...responses)
  const client = createCrudClient({ orders: orderResource() }, { baseUrl: BASE, fetch: fake.fetch })
  return { ...fake, client }
}
const only = <T,>(requests: readonly T[]): T => { expect(requests).toHaveLength(1); return requests[0]! }

afterEach(() => { vi.unstubAllGlobals() })

describe("list", () => {
  it("sends a GET with no body and no write headers, and decodes the page", async () => {
    const { client, requests } = setup(json({ rows: [record], rowCount: 1, page: 1, pageSize: 10 }))
    const result = await client.orders.list()
    const request = only(requests)
    expect(request.url).toBe(`${BASE}/orders`)
    expect(request.method).toBe("GET")
    expect(request.body).toBeUndefined()
    expect(request.headers.get("accept")).toBe("application/json")
    for (const name of ["idempotency-key", "if-match", "content-type"]) expect(request.headers.has(name)).toBe(false)
    expect(result).toMatchObject({ ok: true, status: 200, outcome: "page", data: { rows: [record], rowCount: 1, page: 1, pageSize: 10 } })
    expect(result).not.toHaveProperty("idempotencyKey")
  })

  it("sends total as a scalar and decodes a page that ran no count and a bounded one", async () => {
    const none = setup(json({ rows: [], page: 1, pageSize: 5, pageInfo: { kind: "offset", hasNextPage: true, hasPreviousPage: false } }))
    const skipped = await none.client.orders.list({ total: "none" })
    expect(new URL(only(none.requests).url).searchParams.get("total")).toBe("none")
    expect(skipped.ok && skipped.data.pageInfo).toEqual({ kind: "offset", hasNextPage: true, hasPreviousPage: false })
    expect(skipped.ok && skipped.data.rowCount).toBeUndefined()
    const bounded = setup(json({ rows: [], rowCount: 10000, rowCountCapped: true, page: 1, pageSize: 5 }))
    const capped = await bounded.client.orders.list()
    expect(capped.ok && capped.data.rowCountCapped).toBe(true)
    // @ts-expect-error an unknown total is a type error
    void none.client.orders.list({ total: "everything" })
  })

  it("serializes the query the way the list handler reads it", async () => {
    const { client, requests } = setup(json({ rows: [], page: 2, pageSize: 5 }))
    await client.orders.list({
      page: 2, pageSize: 5, fields: ["id", "name"],
      sorting: [{ id: "name", desc: true }], filters: { logic: "AND", search: "a b", conditions: [{ field: "quantity", operator: "gte", value: 2 }] },
    }, { consistency: "strong" })
    const url = new URL(only(requests).url)
    expect(Object.fromEntries(url.searchParams)).toEqual({
      page: "2", pageSize: "5", consistency: "strong", fields: "id,name",
      sorting: '[{"id":"name","desc":true}]',
      filters: '{"logic":"AND","search":"a b","conditions":[{"field":"quantity","operator":"gte","value":2}]}',
    })
    expect([...url.searchParams.keys()]).toHaveLength(6)
  })

  it("serializes scalars, arrays and omitted values", () => {
    expect(serializeListQuery(undefined)).toBe("")
    expect(serializeListQuery({})).toBe("")
    expect(serializeListQuery({ a: "x", b: 1, c: false, d: undefined, e: null, f: [1, 2], fields: ["a"], g: { h: 1 } })).toBe("a=x&b=1&c=false&f=%5B1%2C2%5D&fields=a&g=%7B%22h%22%3A1%7D")
    // `fields` is comma-joined only when it is a list of names.
    expect(serializeListQuery({ fields: [1, 2] })).toBe("fields=%5B1%2C2%5D")
    expect(serializeListQuery({ fields: "a,b" })).toBe("fields=a%2Cb")
  })

  it("passes the signal and credentials to fetch and strips trailing slashes of the base URL", async () => {
    const fake = fakeFetch(json({ rows: [], page: 1, pageSize: 10 }))
    const client = createCrudClient({ orders: orderResource() }, { baseUrl: `${BASE}//`, fetch: fake.fetch, credentials: "include" })
    const controller = new AbortController()
    await client.orders.list({}, { signal: controller.signal })
    const request = only(fake.requests)
    expect(request.url).toBe(`${BASE}/orders`)
    expect(request.init.credentials).toBe("include")
    expect(request.init.signal).toBe(controller.signal)
  })

  it("sends neither credentials nor signal when not asked", async () => {
    const { client, requests } = setup(json({ rows: [], page: 1, pageSize: 10 }))
    await client.orders.list()
    expect(only(requests).init).not.toHaveProperty("credentials")
    expect(only(requests).init).not.toHaveProperty("signal")
  })
})

describe("get", () => {
  it("encodes the id into the path and decodes the record", async () => {
    const { client, requests } = setup(json(record))
    const result = await client.orders.get("a/b c")
    expect(only(requests).url).toBe(`${BASE}/orders/a%2Fb%20c`)
    expect(only(requests).method).toBe("GET")
    expect(result).toMatchObject({ ok: true, outcome: "record", data: record })
  })

  it("refuses a missing or empty id before sending anything", async () => {
    const { client, requests } = setup(json(record))
    await expect(client.orders.get("")).rejects.toBeInstanceOf(CrudClientMisuseError)
    await expect(client.orders.get(undefined as never)).rejects.toThrow("needs the record id")
    await expect(client.orders.get({} as never)).rejects.toBeInstanceOf(CrudClientMisuseError)
    expect(requests).toHaveLength(0)
  })

  it("accepts a numeric id", async () => {
    const { client, requests } = setup(json(record))
    await client.orders.get(7 as never)
    expect(only(requests).url).toBe(`${BASE}/orders/7`)
  })
})

describe("create", () => {
  it("sends the body as JSON with a generated Idempotency-Key and exposes it", async () => {
    const { client, requests } = setup(json(record, 201))
    const result = await client.orders.create({ name: "first", quantity: 3 })
    const request = only(requests)
    expect(request.method).toBe("POST")
    expect(request.url).toBe(`${BASE}/orders`)
    expect(request.body).toBe('{"name":"first","quantity":3}')
    expect(request.headers.get("content-type")).toBe("application/json")
    expect(request.headers.get("idempotency-key")).toMatch(UUID)
    expect(request.headers.has("if-match")).toBe(false)
    expect(result).toMatchObject({ ok: true, status: 201, outcome: "record", data: record, idempotencyKey: request.headers.get("idempotency-key") })
  })

  it("generates a fresh key per call, and uses the idempotencyKey option when given", async () => {
    const fake = fakeFetch(json(record, 201))
    const keys = ["k-1", "k-2"]
    const client = createCrudClient({ orders: orderResource() }, { baseUrl: BASE, fetch: fake.fetch, idempotencyKey: () => keys.shift()! })
    await client.orders.create({ name: "a", quantity: 1 })
    await client.orders.create({ name: "a", quantity: 1 })
    expect(fake.requests.map((request) => request.headers.get("idempotency-key"))).toEqual(["k-1", "k-2"])
    const plain = setup(json(record, 201))
    await plain.client.orders.create({ name: "a", quantity: 1 })
    await plain.client.orders.create({ name: "a", quantity: 1 })
    expect(plain.requests[0]!.headers.get("idempotency-key")).not.toBe(plain.requests[1]!.headers.get("idempotency-key"))
  })

  it("reuses the key of a retry, in preference to the generator", async () => {
    const generator = vi.fn(() => "generated")
    const fake = fakeFetch(json(record, 201))
    const client = createCrudClient({ orders: orderResource() }, { baseUrl: BASE, fetch: fake.fetch, idempotencyKey: generator })
    const first = await client.orders.create({ name: "a", quantity: 1 }, { idempotencyKey: "retry-me" })
    const again = await client.orders.create({ name: "a", quantity: 1 }, { idempotencyKey: first.idempotencyKey })
    expect(fake.requests.map((request) => request.headers.get("idempotency-key"))).toEqual(["retry-me", "retry-me"])
    expect(again.idempotencyKey).toBe("retry-me")
    expect(generator).not.toHaveBeenCalled()
  })

  it("decodes CREATED_OUTSIDE_READ_SCOPE as its own outcome", async () => {
    const { client } = setup(json({ success: true, reason: "CREATED_OUTSIDE_READ_SCOPE" }, 201))
    const result = await client.orders.create({ name: "a", quantity: 1 })
    expect(result).toMatchObject({ ok: true, status: 201, outcome: "outside-read-scope", data: { success: true, reason: "CREATED_OUTSIDE_READ_SCOPE" } })
  })

  it("does not take a record that merely resembles the outside-read-scope body for it", async () => {
    for (const body of [
      { success: true, reason: "UPDATED_OUTSIDE_READ_SCOPE" },
      { success: false, reason: "CREATED_OUTSIDE_READ_SCOPE" },
      { success: true, reason: "CREATED_OUTSIDE_READ_SCOPE", id: ID },
    ]) {
      const { client } = setup(json(body, 201))
      expect(await client.orders.create({ name: "a", quantity: 1 })).toMatchObject({ ok: true, outcome: "record", data: body })
    }
  })

  it("sends the configured headers, but never a default Idempotency-Key or the client's own headers from them", async () => {
    const fake = fakeFetch(json(record, 201))
    const client = createCrudClient({ orders: orderResource() }, {
      baseUrl: BASE, fetch: fake.fetch,
      headers: { authorization: "Bearer t", "idempotency-key": "from-default-headers", accept: "text/plain", "content-type": "text/plain" },
    })
    await client.orders.create({ name: "a", quantity: 1 }, { idempotencyKey: "own" })
    const request = only(fake.requests)
    expect(request.headers.get("authorization")).toBe("Bearer t")
    expect(request.headers.get("idempotency-key")).toBe("own")
    expect(request.headers.get("accept")).toBe("application/json")
    expect(request.headers.get("content-type")).toBe("application/json")
  })

  it("calls a header function for every request, and awaits it", async () => {
    const fake = fakeFetch(json(record))
    let n = 0
    const client = createCrudClient({ orders: orderResource() }, { baseUrl: BASE, fetch: fake.fetch, headers: async () => ({ "x-csrf": `t${String(++n)}` }) })
    await client.orders.get(ID)
    await client.orders.get(ID)
    expect(fake.requests.map((request) => request.headers.get("x-csrf"))).toEqual(["t1", "t2"])
  })

  it("refuses a malformed Idempotency-Key before sending, whether given or generated", async () => {
    const { client, requests } = setup(json(record, 201))
    for (const key of ["", " a", "a ", "a\nb", "é", "x".repeat(256), 5 as never]) {
      await expect(client.orders.create({ name: "a", quantity: 1 }, { idempotencyKey: key })).rejects.toBeInstanceOf(CrudClientMisuseError)
    }
    const generated = createCrudClient({ orders: orderResource() }, { baseUrl: BASE, fetch: fakeFetch(json(record)).fetch, idempotencyKey: () => "" })
    await expect(generated.orders.create({ name: "a", quantity: 1 })).rejects.toThrow("Idempotency-Key")
    expect(requests).toHaveLength(0)
    // The longest allowed key passes.
    await client.orders.create({ name: "a", quantity: 1 }, { idempotencyKey: "x".repeat(255) })
    await client.orders.create({ name: "a", quantity: 1 }, { idempotencyKey: " " .repeat(0) + "x" })
    expect(requests).toHaveLength(2)
  })

  it("asks for an idempotencyKey option where crypto.randomUUID is missing", async () => {
    vi.stubGlobal("crypto", {})
    const { client, requests } = setup(json(record, 201))
    await expect(client.orders.create({ name: "a", quantity: 1 })).rejects.toThrow("idempotencyKey option")
    expect(requests).toHaveLength(0)
    vi.stubGlobal("crypto", undefined)
    await expect(client.orders.create({ name: "a", quantity: 1 })).rejects.toBeInstanceOf(CrudClientMisuseError)
    // A key given by the caller needs no crypto.
    await client.orders.create({ name: "a", quantity: 1 }, { idempotencyKey: "mine" })
    expect(requests).toHaveLength(1)
  })
})

describe("update", () => {
  it("sends PATCH with a strong If-Match and an Idempotency-Key", async () => {
    const { client, requests } = setup(json({ ...record, version: 4 }))
    const result = await client.orders.update(ID, { quantity: 5 }, { version: 3 })
    const request = only(requests)
    expect(request.method).toBe("PATCH")
    expect(request.url).toBe(`${BASE}/orders/${ID}`)
    expect(request.body).toBe('{"quantity":5}')
    expect(request.headers.get("if-match")).toBe('"3"')
    expect(request.headers.get("idempotency-key")).toMatch(UUID)
    expect(result).toMatchObject({ ok: true, status: 200, outcome: "record", idempotencyKey: request.headers.get("idempotency-key") })
  })

  it("sends version 0 and the largest safe version", async () => {
    const { client, requests } = setup(json(record))
    await client.orders.update(ID, {}, { version: 0 })
    await client.orders.update(ID, {}, { version: Number.MAX_SAFE_INTEGER })
    expect(requests.map((request) => request.headers.get("if-match"))).toEqual(['"0"', `"${String(Number.MAX_SAFE_INTEGER)}"`])
  })

  it("refuses a missing or malformed version before sending anything", async () => {
    const { client, requests } = setup(json(record))
    for (const version of [undefined, -1, 1.5, Number.NaN, Number.MAX_SAFE_INTEGER + 1, "3", null]) {
      await expect(client.orders.update(ID, {}, { version } as never)).rejects.toThrow("version must be")
      await expect(client.orders.delete(ID, { version } as never)).rejects.toThrow("version must be")
    }
    await expect(client.orders.update(ID, {}, undefined as never)).rejects.toBeInstanceOf(CrudClientMisuseError)
    await expect(client.orders.delete(ID, undefined as never)).rejects.toBeInstanceOf(CrudClientMisuseError)
    expect(requests).toHaveLength(0)
  })

  it("decodes UPDATED_OUTSIDE_READ_SCOPE as its own outcome", async () => {
    const { client } = setup(json({ success: true, reason: "UPDATED_OUTSIDE_READ_SCOPE" }))
    expect(await client.orders.update(ID, { name: "b" }, { version: 1 })).toMatchObject({ ok: true, outcome: "outside-read-scope", data: { reason: "UPDATED_OUTSIDE_READ_SCOPE" } })
    const created = setup(json({ success: true, reason: "CREATED_OUTSIDE_READ_SCOPE" }))
    expect(await created.client.orders.update(ID, { name: "b" }, { version: 1 })).toMatchObject({ outcome: "record" })
  })

  it("lets a retry reuse the key", async () => {
    const { client, requests } = setup(json(record))
    await client.orders.update(ID, {}, { version: 1, idempotencyKey: "u-1" })
    expect(only(requests).headers.get("idempotency-key")).toBe("u-1")
  })
})

describe("delete", () => {
  it("sends DELETE with If-Match and an Idempotency-Key and no body", async () => {
    const { client, requests } = setup(json({ message: "Deleted" }))
    const result = await client.orders.delete(ID, { version: 2 })
    const request = only(requests)
    expect(request.method).toBe("DELETE")
    expect(request.url).toBe(`${BASE}/orders/${ID}`)
    expect(request.body).toBeUndefined()
    expect(request.headers.has("content-type")).toBe(false)
    expect(request.headers.get("if-match")).toBe('"2"')
    expect(request.headers.get("idempotency-key")).toMatch(UUID)
    expect(result).toMatchObject({ ok: true, status: 200, outcome: "deleted", data: { message: "Deleted" }, idempotencyKey: request.headers.get("idempotency-key") })
  })
})

describe("HTTP errors are results", () => {
  it("decodes the error envelope with its code, message and details, and the response metadata", async () => {
    const details = [{ code: "invalid_type", path: "name", message: "Required" }]
    const { client } = setup(json({ error: "Validation failed", code: "VALIDATION_ERROR", details }, 400, { "x-request-id": "req-1" }))
    const result = await client.orders.create({ name: "a", quantity: 1 })
    expect(result).toMatchObject({ ok: false, status: 400, error: { code: "VALIDATION_ERROR", message: "Validation failed", details }, requestId: "req-1", retryAfterSeconds: undefined })
    expect(result.idempotencyKey).toMatch(UUID)
    if (!result.ok) expect(result.headers.get("x-request-id")).toBe("req-1")
  })

  it("keeps a missing details undefined and reads Retry-After", async () => {
    const { client } = setup(json({ error: "Slow down", code: "RATE_LIMIT_EXCEEDED" }, 429, { "retry-after": "7" }))
    const result = await client.orders.list()
    expect(result).toMatchObject({ ok: false, status: 429, error: { code: "RATE_LIMIT_EXCEEDED", message: "Slow down", details: undefined }, retryAfterSeconds: 7, requestId: undefined })
    expect(result).not.toHaveProperty("idempotencyKey")
    const dated = setup(json({ error: "x", code: "SERVICE_UNAVAILABLE" }, 503, { "retry-after": "Wed, 21 Oct 2026 07:28:00 GMT" }))
    expect(await dated.client.orders.list()).toMatchObject({ ok: false, retryAfterSeconds: undefined })
  })

  it("returns a stale version as a 409 result", async () => {
    const { client } = setup(json({ error: "Conflict", code: "OPTIMISTIC_CONCURRENCY_FAILED" }, 409))
    expect(await client.orders.update(ID, {}, { version: 1 })).toMatchObject({ ok: false, status: 409, error: { code: "OPTIMISTIC_CONCURRENCY_FAILED" } })
    expect(await client.orders.delete(ID, { version: 1 })).toMatchObject({ ok: false, status: 409 })
  })

  it("does not trust a body that is not the envelope", async () => {
    const html = setup(new Response("<html>Bad gateway</html>", { status: 502 }))
    expect(await html.client.orders.get(ID)).toMatchObject({ ok: false, status: 502, error: { code: "UNEXPECTED_RESPONSE", message: "HTTP 502", details: "<html>Bad gateway</html>" } })
    const empty = setup(new Response(null, { status: 500 }))
    expect(await empty.client.orders.get(ID)).toMatchObject({ ok: false, error: { code: "UNEXPECTED_RESPONSE", details: undefined } })
    for (const body of [{ code: "X" }, { error: "x" }, { error: 1, code: "X" }, { error: "x", code: 1 }, ["a"]]) {
      const odd = setup(json(body, 500))
      expect(await odd.client.orders.get(ID)).toMatchObject({ ok: false, error: { code: "UNEXPECTED_RESPONSE", details: body } })
    }
  })

  it("treats a status outside 2xx as an error, whatever the body", async () => {
    for (const status of [300, 301, 404]) {
      const { client } = setup(new Response(JSON.stringify(record), { status }))
      expect((await client.orders.get(ID)).ok).toBe(false)
    }
    expect((await setup(json(record, 299)).client.orders.get(ID)).ok).toBe(true)
    expect((await setup(json(record, 200)).client.orders.get(ID)).ok).toBe(true)
    expect((await setup(json({ error: "x", code: "Y" }, 300)).client.orders.get(ID)).ok).toBe(false)
  })
})

describe("transport failures throw", () => {
  it("throws with the cause when fetch rejects, and carries the key of a write so it can be retried", async () => {
    const cause = new TypeError("network down")
    const client = createCrudClient({ orders: orderResource() }, { baseUrl: BASE, fetch: () => Promise.reject(cause) })
    const error = await client.orders.create({ name: "a", quantity: 1 }, { idempotencyKey: "k-1" }).catch((caught: unknown) => caught)
    expect(error).toBeInstanceOf(CrudClientTransportError)
    expect(error).toMatchObject({ code: "CRUD_CLIENT_TRANSPORT", idempotencyKey: "k-1", cause, name: "CrudClientTransportError" })
    expect((error as Error).message).toBe("POST /orders did not complete: network down")
    const read = await client.orders.get(ID).catch((caught: unknown) => caught)
    expect(read).toMatchObject({ idempotencyKey: undefined })
    expect((read as Error).message).toBe(`GET /orders/${ID} did not complete: network down`)
  })

  it("describes a non-Error rejection", async () => {
    const client = createCrudClient({ orders: orderResource() }, { baseUrl: BASE, fetch: () => Promise.reject("boom") })
    await expect(client.orders.list()).rejects.toThrow("GET /orders did not complete: boom")
  })

  it("throws when the body cannot be read", async () => {
    const broken = { status: 200, headers: new Headers(), text: () => Promise.reject(new Error("aborted")) } as unknown as Response
    const client = createCrudClient({ orders: orderResource() }, { baseUrl: BASE, fetch: () => Promise.resolve(broken) })
    await expect(client.orders.list()).rejects.toBeInstanceOf(CrudClientTransportError)
  })

  it("throws when a success body is not the JSON object the operation returns", async () => {
    const bodies: Array<[string, Response]> = [
      ["empty", new Response(null, { status: 200 })],
      ["text", new Response("not json", { status: 200 })],
      ["array", json([record])],
      ["null", json(null)],
      ["string", json("x")],
    ]
    for (const [, response] of bodies) {
      const { client } = setup(response)
      await expect(client.orders.get(ID)).rejects.toBeInstanceOf(CrudClientTransportError)
      await expect(client.orders.create({ name: "a", quantity: 1 }, { idempotencyKey: "k" })).rejects.toMatchObject({ idempotencyKey: "k" })
      await expect(client.orders.delete(ID, { version: 1, idempotencyKey: "d" })).rejects.toMatchObject({ idempotencyKey: "d" })
    }
    const { client } = setup(json({ page: 1 }))
    await expect(client.orders.list()).rejects.toThrow("not the expected JSON object")
  })
})

describe("the default fetch", () => {
  it("is the global fetch, looked up on every call", async () => {
    const calls: string[] = []
    vi.stubGlobal("fetch", (url: string) => { calls.push(url); return Promise.resolve(json(record)) })
    const client = createCrudClient({ orders: orderResource() }, { baseUrl: BASE })
    await client.orders.get(ID)
    expect(calls).toEqual([`${BASE}/orders/${ID}`])
  })
})

describe("misuse", () => {
  it("refuses a client without a base URL", () => {
    for (const baseUrl of ["", "   ", undefined as never, 5 as never]) {
      expect(() => createCrudClient({ orders: orderResource() }, { baseUrl })).toThrow(CrudClientMisuseError)
    }
    expect(() => createCrudClient({ orders: orderResource() }, { baseUrl: "" })).toThrow("needs a baseUrl")
  })

  it("refuses a resource whose route bindings do not match its handlers, as the OpenAPI generator does", () => {
    const resource = orderResource()
    const broken = { ...resource, routeBindings: { ...resource.routeBindings, create: undefined } } as never
    expect(() => createCrudClient({ orders: broken }, { baseUrl: BASE })).toThrow(ConfigurationError)
  })

  it("rejects a call to a route the entity disables, without sending anything", async () => {
    const fake = fakeFetch(json(record))
    const client = createCrudClient({ orders: orderResource({ routes: { update: false, delete: false }, versionField: undefined }) }, { baseUrl: BASE, fetch: fake.fetch })
    await expect(client.orders.update(ID, {}, { version: 1 })).rejects.toThrow('The update route of "orders" is disabled by its entity')
    await expect(client.orders.delete(ID, { version: 1 })).rejects.toBeInstanceOf(CrudClientMisuseError)
    expect(fake.requests).toHaveLength(0)
    await client.orders.get(ID)
    expect(fake.requests).toHaveLength(1)
    const noList = createCrudClient({ orders: orderResource({ routes: { list: false, detail: false, create: false } }) }, { baseUrl: BASE, fetch: fake.fetch })
    for (const call of [() => noList.orders.list(), () => noList.orders.get(ID), () => noList.orders.create({ name: "a", quantity: 1 })]) {
      await expect(call()).rejects.toThrow("is disabled by its entity")
    }
  })

  it("is a frozen object with one entry per resource", () => {
    const client = createCrudClient({ a: orderResource({ moduleKey: "shop.a", path: "/a" }), b: orderResource({ moduleKey: "shop.b", path: "/b" }) }, { baseUrl: BASE })
    expect(Object.keys(client)).toEqual(["a", "b"])
    expect(Object.isFrozen(client)).toBe(true)
    expect(Object.keys(client.a)).toEqual(["list", "get", "create", "update", "delete"])
  })

  it("keeps resources apart", async () => {
    const fake = fakeFetch(json(record))
    const client = createCrudClient({ a: orderResource({ moduleKey: "shop.a", path: "/a" }), b: orderResource({ moduleKey: "shop.b", path: "/b" }) }, { baseUrl: BASE, fetch: fake.fetch })
    await client.b.get(ID)
    await client.a.get(ID)
    expect(fake.requests.map((request) => request.url)).toEqual([`${BASE}/b/${ID}`, `${BASE}/a/${ID}`])
  })
})

describe("the idempotency policy is read, not assumed", () => {
  const resources = { orders: orderResource() }
  const send = async (mode: "required" | "derived" | "forbidden" | undefined) => {
    const fake = fakeFetch(json(record, 201))
    const client = buildCrudClientWithPolicy(resources, { baseUrl: BASE, fetch: fake.fetch, headers: { "Idempotency-Key": "from-defaults" } }, () => mode) as unknown as ReturnType<typeof createCrudClient<typeof resources>>
    const result = await client.orders.create({ name: "a", quantity: 1 }, { idempotencyKey: "own" })
    return { request: only(fake.requests), result }
  }

  it("sends the key for a required operation only", async () => {
    expect((await send("required")).request.headers.get("idempotency-key")).toBe("own")
    for (const mode of ["derived", "forbidden", undefined] as const) {
      const { request, result } = await send(mode)
      expect(request.headers.has("idempotency-key")).toBe(false)
      expect(result).not.toHaveProperty("idempotencyKey")
      expect(result.ok).toBe(true)
    }
  })

  it("does not generate or validate a key for an operation that sends none", async () => {
    const generator = vi.fn(() => "")
    const fake = fakeFetch(json(record, 201))
    const client = buildCrudClientWithPolicy(resources, { baseUrl: BASE, fetch: fake.fetch, idempotencyKey: generator }, () => "forbidden") as unknown as ReturnType<typeof createCrudClient<typeof resources>>
    await client.orders.create({ name: "a", quantity: 1 })
    await client.orders.update(ID, {}, { version: 1 })
    expect(generator).not.toHaveBeenCalled()
    expect(fake.requests.every((request) => !request.headers.has("idempotency-key"))).toBe(true)
  })
})

describe("describeCrudClient", () => {
  it("lists one operation per enabled route with its path, policy and outcomes", () => {
    const operations = describeCrudClient({ orders: orderResource() })
    expect(operations.map(({ method, httpMethod, path, idempotency, versioned, successStatus, outcomes, operationId }) => ({ method, httpMethod, path, idempotency, versioned, successStatus, outcomes, operationId }))).toEqual([
      { method: "list", httpMethod: "GET", path: "/orders", idempotency: undefined, versioned: false, successStatus: 200, outcomes: ["page"], operationId: "shop.orders.list" },
      { method: "get", httpMethod: "GET", path: "/orders/{id}", idempotency: undefined, versioned: false, successStatus: 200, outcomes: ["record"], operationId: "shop.orders.detail" },
      { method: "create", httpMethod: "POST", path: "/orders", idempotency: "required", versioned: false, successStatus: 201, outcomes: ["record", "outside-read-scope"], operationId: "shop.orders.create" },
      { method: "update", httpMethod: "PATCH", path: "/orders/{id}", idempotency: "required", versioned: true, successStatus: 200, outcomes: ["record", "outside-read-scope"], operationId: "shop.orders.update" },
      { method: "delete", httpMethod: "DELETE", path: "/orders/{id}", idempotency: "required", versioned: true, successStatus: 200, outcomes: ["deleted"], operationId: "shop.orders.delete" },
    ])
    expect(operations.every((operation) => operation.resource === "orders" && operation.routeKey === `route.${operation.action}`)).toBe(true)
  })

  it("omits the routes an entity disables", () => {
    const operations = describeCrudClient({ orders: orderResource({ routes: { update: false, delete: false, create: false }, versionField: undefined }) })
    expect(operations.map((operation) => operation.action)).toEqual(["list", "detail"])
  })

  it("sends no If-Match where the entity has no version field", async () => {
    const resource = orderResource()
    const unversioned = { ...resource, definition: { ...resource.definition, entity: { ...resource.definition.entity, versionField: undefined } } } as never
    expect(describeCrudClient({ orders: unversioned }).filter((operation) => operation.versioned)).toEqual([])
    const fake = fakeFetch(json(record))
    const client = createCrudClient({ orders: unversioned }, { baseUrl: BASE, fetch: fake.fetch }) as unknown as ReturnType<typeof createCrudClient<{ orders: ReturnType<typeof orderResource> }>>
    await client.orders.update(ID, {}, {} as never)
    expect(only(fake.requests).headers.has("if-match")).toBe(false)
  })

  it("reads the version field of optimisticConcurrency too", () => {
    const resource = orderResource()
    const viaConcurrency = { ...resource, definition: { ...resource.definition, entity: { ...resource.definition.entity, versionField: undefined }, optimisticConcurrency: { versionField: "version" } } } as never
    expect(describeCrudClient({ orders: viaConcurrency }).filter((operation) => operation.versioned).map((operation) => operation.action)).toEqual(["update", "delete"])
  })
})

describe("include", () => {
  const withIncludes = () => {
    const fake = fakeFetch(json({ rows: [], page: 1, pageSize: 10 }), json({ ...record, twin: null }))
    const client = createCrudClient({ orders: orderResource({ includes: { list: ["twin"], detail: ["twin"] } }) }, { baseUrl: BASE, fetch: fake.fetch })
    return { ...fake, client }
  }

  it("sends the allowlisted paths comma-separated on a list and a detail read", async () => {
    const { client, requests } = withIncludes()
    await client.orders.list<{ twin: CrudRelationOne<OrderRow> }>({ page: 1 }, { include: ["twin"] })
    await client.orders.get<{ twin: CrudRelationOne<OrderRow> }>(ID, { include: ["twin", "twin"] })
    expect(new URL(requests[0]!.url).searchParams.get("include")).toBe("twin")
    expect(new URL(requests[0]!.url).searchParams.get("page")).toBe("1")
    expect(new URL(requests[1]!.url).searchParams.get("include")).toBe("twin")
  })

  it("types the relations it is told about when the definition cannot carry them", async () => {
    const { client } = withIncludes()
    await client.orders.list()
    const result = await client.orders.get<{ twin: CrudRelationOne<OrderRow> }>(ID, { include: ["twin"] })
    if (result.ok) expect(result.data.twin).toBeNull()
  })

  it("sends no include parameter when none is asked for", async () => {
    const { client, requests } = withIncludes()
    await client.orders.list()
    expect(new URL(requests[0]!.url).searchParams.has("include")).toBe(false)
  })

  it.each([[["nope"]], [[]], [["twin", "twin.twin"]]])("refuses %j before sending", async (include) => {
    const { client, requests } = withIncludes()
    // The paths are refused at runtime too: a cast or an untyped caller still reaches the client.
    await expect(client.orders.get(ID, { include: include as never })).rejects.toBeInstanceOf(CrudClientMisuseError)
    await expect(client.orders.list(undefined, { include: include as never })).rejects.toBeInstanceOf(CrudClientMisuseError)
    expect(requests).toHaveLength(0)
  })

  it("refuses include on an entity that allowlists nothing", async () => {
    const { client, requests } = setup(json(record))
    // @ts-expect-error the definition carries no allowlist, so no path compiles
    await expect(client.orders.get(ID, { include: ["twin"] })).rejects.toBeInstanceOf(CrudClientMisuseError)
    expect(requests).toHaveLength(0)
  })
})

describe("read consistency", () => {
  const bounded = { list: { allow: ["strong", "bounded-stale"], minLagMs: 1000 }, detail: { allow: ["bounded-stale", "eventual"], minLagMs: 100 } } as const
  const boundedClient = (...responses: Parameters<typeof fakeFetch>) => {
    const fake = fakeFetch(...responses)
    return { ...fake, client: createCrudClient({ orders: orderResource({ readConsistency: bounded as never }) }, { baseUrl: BASE, fetch: fake.fetch }) }
  }
  const sent = (requests: readonly { url: string }[]) => Object.fromEntries(new URL(requests[0]!.url).searchParams)

  it("sends a class as consistency and a bounded-stale bound as consistency and maxLagMs", async () => {
    const list = boundedClient(json({ rows: [], page: 1, pageSize: 10 }))
    await list.client.orders.list({ page: 1 }, { consistency: "strong" })
    expect(sent(list.requests)).toEqual({ page: "1", consistency: "strong" })
    const stale = boundedClient(json({ rows: [], page: 1, pageSize: 10 }))
    await stale.client.orders.list(undefined, { consistency: { class: "bounded-stale", maxLagMs: 2500 } })
    expect(sent(stale.requests)).toEqual({ consistency: "bounded-stale", maxLagMs: "2500" })
    const detail = boundedClient(json(record))
    await detail.client.orders.get(ID, { consistency: { class: "bounded-stale", maxLagMs: 100 } })
    expect(new URL(detail.requests[0]!.url).pathname).toBe(`/orders/${ID}`)
    expect(sent(detail.requests)).toEqual({ consistency: "bounded-stale", maxLagMs: "100" })
    const eventual = boundedClient(json(record))
    await eventual.client.orders.get(ID, { consistency: "eventual" })
    expect(sent(eventual.requests)).toEqual({ consistency: "eventual" })
  })

  it("sends no consistency parameter when none is asked for", async () => {
    const { client, requests } = boundedClient(json({ rows: [], page: 1, pageSize: 10 }))
    await client.orders.list({ page: 1 })
    expect(sent(requests)).toEqual({ page: "1" })
  })

  it("composes with include and the list query", async () => {
    const fake = fakeFetch(json({ rows: [], page: 1, pageSize: 10 }))
    const client = createCrudClient({ orders: orderResource({ readConsistency: bounded as never, includes: { list: ["twin"] } }) }, { baseUrl: BASE, fetch: fake.fetch })
    await client.orders.list({ page: 2 }, { include: ["twin"], consistency: { class: "bounded-stale", maxLagMs: 1000 } } as never)
    expect(sent(fake.requests)).toEqual({ page: "2", include: "twin", consistency: "bounded-stale", maxLagMs: "1000" })
  })

  it.each([
    ["a bound below the route's floor", { class: "bounded-stale", maxLagMs: 999 }],
    ["a negative bound", { class: "bounded-stale", maxLagMs: -1 }],
    ["a fractional bound", { class: "bounded-stale", maxLagMs: 1.5 }],
    ["a non-finite bound", { class: "bounded-stale", maxLagMs: Number.POSITIVE_INFINITY }],
    ["NaN", { class: "bounded-stale", maxLagMs: Number.NaN }],
    ["a string bound", { class: "bounded-stale", maxLagMs: "1000" }],
    ["no bound", { class: "bounded-stale" }],
    ["a bound above the largest", { class: "bounded-stale", maxLagMs: 7 * 24 * 60 * 60 * 1000 + 1 }],
    ["a fallback the caller may not ask for", { class: "bounded-stale", maxLagMs: 1000, fallbackToPrimary: true }],
    ["transaction", "transaction"],
    ["the bare string bounded-stale", "bounded-stale"],
    ["an unknown class", "bogus"],
    ["a class the route does not accept", "eventual"],
    ["a number", 5],
    ["null", null],
  ])("refuses %s before sending anything", async (_name, consistency) => {
    const { client, requests } = boundedClient(json({ rows: [], page: 1, pageSize: 10 }))
    await expect(client.orders.list(undefined, { consistency: consistency as never })).rejects.toBeInstanceOf(CrudClientMisuseError)
    expect(requests).toHaveLength(0)
  })

  it("refuses bounded-stale on a route that never opted in, and what the detail route does not accept", async () => {
    const plain = setup(json({ rows: [], page: 1, pageSize: 10 }))
    await expect(plain.client.orders.list(undefined, { consistency: { class: "bounded-stale", maxLagMs: 60_000 } })).rejects.toBeInstanceOf(CrudClientMisuseError)
    const { client, requests } = boundedClient(json(record))
    await expect(client.orders.get(ID, { consistency: "strong" })).rejects.toBeInstanceOf(CrudClientMisuseError)
    await expect(client.orders.get(ID, { consistency: { class: "bounded-stale", maxLagMs: 99 } })).rejects.toBeInstanceOf(CrudClientMisuseError)
    expect(requests).toHaveLength(0)
  })

  it("reports what served the read from the response headers, on a success and a refusal", async () => {
    const replica = boundedClient(json({ rows: [], page: 1, pageSize: 10 }, 200, { "x-xonava-read-source": "replica", "x-xonava-read-lag-ms": "42" }))
    expect(await replica.client.orders.list(undefined, { consistency: { class: "bounded-stale", maxLagMs: 1000 } })).toMatchObject({ ok: true, readSource: { source: "replica", lagMs: 42, fellBackToPrimary: false } })
    const fell = boundedClient(json(record, 200, { "x-xonava-read-source": "primary", "x-xonava-read-lag-ms": "0", "x-xonava-read-fallback": "primary" }))
    expect(await fell.client.orders.get(ID, { consistency: { class: "bounded-stale", maxLagMs: 100 } })).toMatchObject({ ok: true, readSource: { source: "primary", lagMs: 0, fellBackToPrimary: true } })
    const strong = boundedClient(json({ rows: [], page: 1, pageSize: 10 }, 200, { "x-xonava-read-source": "primary" }))
    const result = await strong.client.orders.list(undefined, { consistency: "strong" })
    expect(result).toMatchObject({ ok: true, readSource: { source: "primary", lagMs: undefined, fellBackToPrimary: false } })
    const lagged = boundedClient(json({ error: "Read replica lag exceeds the requested bound", code: "READ_LAG_EXCEEDED" }, 503, { "retry-after": "1" }))
    expect(await lagged.client.orders.list(undefined, { consistency: { class: "bounded-stale", maxLagMs: 1000 } })).toMatchObject({ ok: false, status: 503, error: { code: "READ_LAG_EXCEEDED" }, retryAfterSeconds: 1, readSource: undefined })
  })

  it("ignores a source header that is not exactly what the server sends", async () => {
    for (const headers of [{ "x-xonava-read-source": "cache" }, { "x-xonava-read-source": "PRIMARY" }, { "x-xonava-read-source": "" }, {}]) {
      const { client } = boundedClient(json({ rows: [], page: 1, pageSize: 10 }, 200, headers))
      expect((await client.orders.list()).readSource).toBeUndefined()
    }
    const { client } = boundedClient(json({ rows: [], page: 1, pageSize: 10 }, 200, { "x-xonava-read-source": "replica", "x-xonava-read-lag-ms": "12ms" }))
    expect((await client.orders.list()).readSource).toEqual({ source: "replica", lagMs: undefined, fellBackToPrimary: false })
  })
})

describe("read consistency types", () => {
  it("offers the three classes and a bounded-stale bound, and nothing a route decides or HTTP cannot carry", () => {
    const ok: import("../index").CrudReadOptions[] = [{ consistency: "strong" }, { consistency: "session" }, { consistency: "eventual" }, { consistency: { class: "bounded-stale", maxLagMs: 1 } }]
    expect(ok).toHaveLength(4)
    // @ts-expect-error the route decides the fallback
    const forced: import("../index").CrudReadOptions = { consistency: { class: "bounded-stale", maxLagMs: 1, fallbackToPrimary: true } }
    // @ts-expect-error transaction has no meaning for a single HTTP read
    const transaction: import("../index").CrudReadOptions = { consistency: "transaction" }
    // @ts-expect-error a bound is required
    const unbounded: import("../index").CrudReadOptions = { consistency: { class: "bounded-stale" } }
    // @ts-expect-error the bare class is not a request
    const bare: import("../index").CrudReadOptions = { consistency: "bounded-stale" }
    expect([forced, transaction, unbounded, bare]).toHaveLength(4)
  })
})
