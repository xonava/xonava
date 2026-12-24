import { describe, expect, it } from "vitest"
import { contractSchema as s, defineRouteContract, generateOpenApiDocument } from "../../adapters/src/openapi/index.js"
import { createFrameworkErrorHandler, frameworkJson, readRouteBody, readRouteQuery, resolveRequestMetadata } from "../../adapters/src/http/index.js"
import { createOperationClient } from "../../adapters/src/client/index.js"
import { assertOpenApiMatchesHandlers, OpenApiMismatchError, type OpenApiHarnessOperationFixture } from "../src/openapi/index.js"

const SESSION = "x-session"
const SECURITY = { session: { type: "apiKey", in: "header", name: SESSION } } as const
const card = s.object({ kind: s.enum(["card"]), last4: s.string({ minLength: 4, maxLength: 4 }) })
const bank = s.object({ kind: s.enum(["iban", "sepa"]), iban: s.string() })

const contracts = {
  search: defineRouteContract({
    operationId: "x.search", method: "GET", path: "/search",
    query: { tag: s.array(s.string({ maxLength: 10 }), { minItems: 1, maxItems: 3 }), n: s.array(s.integer({ minimum: 0 }), { maxItems: 2 }).optional(), flag: s.boolean().optional() },
    output: s.object({ tags: s.array(s.string()), sum: s.integer() }),
    responseHeaders: { "x-total": s.integer({ minimum: 0 }), "x-next": s.string().optional() },
  }),
  remove: defineRouteContract({ operationId: "x.remove", method: "DELETE", path: "/items/{id}", params: { id: s.uuid() }, output: s.empty(), successStatus: 204, idempotency: "forbidden" }),
  accept: defineRouteContract({ operationId: "x.accept", method: "POST", path: "/accept", output: s.empty(), successStatus: 202, idempotency: "forbidden" }),
  pay: defineRouteContract({
    operationId: "x.pay", method: "POST", path: "/pay", idempotency: "forbidden",
    body: s.oneOf("kind", [card, bank]), output: s.oneOf("kind", [card, bank]),
  }),
  note: defineRouteContract({
    operationId: "x.note", method: "PUT", path: "/note", idempotency: "forbidden",
    body: s.text({ mediaTypes: ["text/plain", "text/markdown"], maxBytes: 32 }),
    output: s.text({ mediaTypes: ["text/plain"], maxBytes: 64 }),
  }),
  blob: defineRouteContract({
    operationId: "x.blob", method: "POST", path: "/blob", idempotency: "forbidden",
    body: s.binary({ mediaTypes: ["application/octet-stream"], maxBytes: 16, lengthRequired: true }),
    output: s.binary({ mediaTypes: ["application/octet-stream"], maxBytes: 16 }),
  }),
}

interface Variant {
  readonly emptyHasBody?: boolean
  readonly emptyHasType?: boolean
  readonly dropHeader?: boolean
  readonly badHeader?: boolean
  readonly wrongType?: boolean
  readonly looseBody?: boolean
  readonly looseQuery?: boolean
  readonly longResponse?: boolean
}

function app(variant: Variant = {}) {
  const fetch = async (request: Request): Promise<Response> => {
    const metadata = resolveRequestMetadata(request)
    const ids = { "x-request-id": metadata.requestId, "x-correlation-id": metadata.correlationId }
    try {
      const url = new URL(request.url)
      if (request.headers.get(SESSION) === null) return Response.json({ error: "Unauthorized", code: "UNAUTHORIZED" }, { status: 401, headers: ids })
      const route = Object.values(contracts).find((contract) => contract.method === request.method && new RegExp(`^${contract.path.replace("{id}", "[^/]+")}$`).test(url.pathname))
      if (route === undefined) return new Response(null, { status: 404 })
      if (route === contracts.search) {
        const query = variant.looseQuery === true
          ? { tag: url.searchParams.getAll("tag"), n: [] as number[] }
          : readRouteQuery(contracts.search, request)
        const headers: Record<string, string> = { ...ids, ...(variant.dropHeader === true ? {} : { "x-total": variant.badHeader === true ? "many" : "2" }) }
        return Response.json({ tags: query.tag, sum: (query.n ?? []).reduce((left, right) => left + right, 0) }, { headers })
      }
      if (route === contracts.remove || route === contracts.accept) {
        const status = route.successStatus
        if (variant.emptyHasBody === true && status === 202) return new Response("done", { status, headers: ids })
        return new Response(null, { status, headers: { ...ids, ...(variant.emptyHasType === true ? { "content-type": "application/json" } : {}) } })
      }
      if (route === contracts.pay) {
        const payment = variant.looseBody === true ? await request.json() as never : await readRouteBody(contracts.pay, request)
        return frameworkJson(payment, { headers: ids })
      }
      if (route === contracts.note) {
        const text = variant.looseBody === true ? await request.text() : await readRouteBody(contracts.note, request)
        return new Response(variant.longResponse === true ? "x".repeat(65) : text, { headers: { ...ids, "content-type": variant.wrongType === true ? "text/html" : "text/plain; charset=utf-8" } })
      }
      const stream = variant.looseBody === true ? request.body! : await readRouteBody(contracts.blob, request)
      return new Response(await new Response(stream).arrayBuffer(), { headers: { ...ids, "content-type": "application/octet-stream" } })
    } catch (error) {
      return createFrameworkErrorHandler({})(error, metadata)
    }
  }
  return fetch
}

const fixtures: Record<string, OpenApiHarnessOperationFixture> = {
  "x.search": {
    request: () => ({ query: { tag: ["a", "b"], n: [1, 2], flag: true } }),
    errors: [{ name: "for a long tag", request: () => ({ query: { tag: ["abcdefghijk"] } }), status: 400, code: "VALIDATION_ERROR" }],
  },
  "x.remove": { request: () => ({ path: { id: "00000000-0000-4000-8000-000000000001" } }) },
  "x.accept": { request: () => ({}) },
  "x.pay": {
    request: () => ({ body: { kind: "sepa", iban: "DE1" } }),
    errors: [
      { name: "with another branch's fields", request: () => ({ body: { kind: "card", iban: "DE1" } }), status: 400, code: "VALIDATION_ERROR" },
      { name: "with no branch", request: () => ({ body: { kind: "cash" } }), status: 400, code: "VALIDATION_ERROR" },
    ],
  },
  "x.note": { request: () => ({ body: "hello", contentType: "text/markdown" }) },
  "x.blob": { request: () => ({ body: new Uint8Array([1, 2, 3]) }) },
}

const document = generateOpenApiDocument({ resources: [], operations: Object.values(contracts) }, { title: "T", version: "1", securitySchemes: SECURITY })
const check = (variant: Variant = {}) => assertOpenApiMatchesHandlers({ resources: [] }, document, { fetch: app(variant), authenticatedHeaders: { [SESSION]: "1" }, fixtures: {}, operations: fixtures })
const problemsOf = async (variant: Variant): Promise<string> => {
  const error = await check(variant).then(() => undefined, (caught: unknown) => caught)
  expect(error).toBeInstanceOf(OpenApiMismatchError)
  return (error as OpenApiMismatchError).problems.join("\n")
}

describe("the behaviour check for arrays, empty and raw bodies, oneOf and response headers", () => {
  it("passes handlers that read their requests by the contract", async () => {
    const report = await check()
    const seen = new Set(report.observed.map((entry) => `${entry.operationId} ${String(entry.status)}`))
    for (const expected of ["x.search 400", "x.remove 204", "x.accept 202", "x.note 415", "x.note 413", "x.blob 413", "x.blob 415", "x.blob 400"]) expect(seen).toContain(expected)
  })

  it.each<[keyof Variant, string]>([
    ["emptyHasBody", "documents as empty"],
    ["emptyHasType", "documents as empty"],
    ["dropHeader", "without the documented header x-total"],
    ["badHeader", "header x-total"],
    ["wrongType", "not text/plain"],
    ["longResponse", "more than the documented 64"],
    ["looseQuery", "too many tag"],
    ["looseBody", "with an oversized body"],
  ])("finds a handler with %s", async (variant, problem) => {
    expect(await problemsOf({ [variant]: true })).toContain(problem)
  })

  it("agrees with the typed client on every route", async () => {
    const client = createOperationClient(contracts, {
      baseUrl: "https://api.example.test",
      headers: { [SESSION]: "1" },
      fetch: (input, init) => {
        const headers = new Headers(init.headers)
        if (init.body instanceof Uint8Array) headers.set("content-length", String(init.body.byteLength))
        return app()(new Request(input, { ...init, headers }))
      },
    })
    const search = await client.search({ query: { tag: ["a"], n: [] } })
    if (!search.ok) throw new Error(search.error.code)
    expect(search.data).toEqual({ tags: ["a"], sum: 0 })
    expect(search.responseHeaders).toEqual({ "x-total": 2 })
    const removed = await client.remove({ params: { id: "00000000-0000-4000-8000-000000000001" } })
    expect(removed).toMatchObject({ ok: true, status: 204, data: undefined })
    const paid = await client.pay({ body: { kind: "card", last4: "4242" } })
    expect(paid).toMatchObject({ ok: true, data: { kind: "card", last4: "4242" } })
    const note = await client.note({ body: "héllo", contentType: "text/plain" })
    expect(note).toMatchObject({ ok: true, data: "héllo" })
    const blob = await client.blob({ body: new Uint8Array([9, 8]) })
    if (!blob.ok) throw new Error(blob.error.code)
    expect([...new Uint8Array(await new Response(blob.data).arrayBuffer())]).toEqual([9, 8])
  })
})
