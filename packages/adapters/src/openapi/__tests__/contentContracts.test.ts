import { describe, expect, it } from "vitest"
import { ConfigurationError, ValidationError } from "@xonava/core/domain"
import { RequestBodyTooLargeError, UnsupportedMediaTypeError } from "../../http/requestBody"
import { readRouteBody, readRouteQuery } from "../../http/routeRequest"
import { compileContractSchema, contractSchema as s } from "../contractSchema"
import { diffOpenApiDocuments } from "../diffOpenApi"
import { generateOpenApiDocument } from "../generateOpenApiDocument"
import { defineRouteContract, routeErrorContext, type RouteContract } from "../routeContract"
import { routeErrorShapes } from "../errorResponses"
import type { OpenApiDocument } from "../types"

const card = s.object({ kind: s.enum(["card"]), last4: s.string() })
const bank = s.object({ kind: s.enum(["iban"]), iban: s.string() })
const cash = s.object({ kind: s.enum(["cash"]) })
const raw = { mediaTypes: ["text/csv"], maxBytes: 8 } as const

const define = (overrides: Record<string, unknown>): RouteContract =>
  defineRouteContract({ operationId: "x.op", method: "POST", path: "/x", idempotency: "forbidden", output: s.object({}), ...overrides } as never)
const get = (overrides: Record<string, unknown>): RouteContract => define({ method: "GET", idempotency: undefined, ...overrides })

describe("declarations that are refused", () => {
  it.each<[string, () => unknown, string]>([
    ["an array without maxItems", () => get({ query: { a: s.array(s.string()).optional() } }), "needs a maxItems"],
    ["an array with maxItems 0", () => get({ query: { a: s.array(s.string(), { maxItems: 0 }).optional() } }), "needs a maxItems"],
    ["a required array without minItems", () => get({ query: { a: s.array(s.string(), { maxItems: 2 }) } }), "needs a minItems of at least 1"],
    ["a required array with minItems 0", () => get({ query: { a: s.array(s.string(), { minItems: 0, maxItems: 2 }) } }), "needs a minItems of at least 1"],
    ["a nullable array", () => get({ query: { a: s.array(s.string(), { maxItems: 2 }).nullable().optional() } }), "cannot be nullable"],
    ["an array of objects", () => get({ query: { a: s.array(s.object({}), { maxItems: 2 }).optional() } }), "must be a scalar"],
    ["an array of json", () => get({ query: { a: s.array(s.json(), { maxItems: 2 }).optional() } }), "must be a scalar"],
    ["an array of nullable items", () => get({ query: { a: s.array(s.string().nullable(), { maxItems: 2 }).optional() } }), "cannot be nullable"],
    ["an array path parameter", () => get({ path: "/x/{id}", params: { id: s.array(s.string(), { minItems: 1, maxItems: 2 }) } }), "must be a scalar"],
    ["a 201 without a body", () => define({ output: s.empty(), successStatus: 201 }), "takes the successStatus 200, 202 or 204"],
    ["an empty request body", () => define({ body: s.empty() }), "body must be"],
    ["an empty() property", () => s.object({ a: s.empty() as never }), "is only a contract's body or output"],
    ["a binary() array item", () => s.array(s.binary(raw) as never), "is only a contract's body or output"],
    ["a text() query parameter", () => get({ query: { a: s.text(raw) } }), "must be a scalar"],
    ["a nullable body kind", () => s.binary(raw).nullable(), "cannot be nullable"],
    ["an optional body kind", () => s.empty().optional(), "cannot be optional"],
    ["a JSON media type", () => s.text({ mediaTypes: ["application/json"], maxBytes: 1 }), "JSON is declared with a schema"],
    ["a +json media type", () => s.binary({ mediaTypes: ["application/problem+json"], maxBytes: 1 }), "JSON is declared with a schema"],
    ["a media type with parameters", () => s.text({ mediaTypes: ["text/plain; charset=utf-8"], maxBytes: 1 }), "mediaTypes must be"],
    ["an uppercase media type", () => s.text({ mediaTypes: ["Text/plain"], maxBytes: 1 }), "mediaTypes must be"],
    ["a partial wildcard", () => s.binary({ mediaTypes: ["image/*"], maxBytes: 1 }), "mediaTypes must be"],
    ["*/* among others", () => s.binary({ mediaTypes: ["*/*", "text/csv"], maxBytes: 1 }), "mediaTypes must be"],
    ["no media type", () => s.binary({ mediaTypes: [] as never, maxBytes: 1 }), "mediaTypes must be"],
    ["a repeated media type", () => s.binary({ mediaTypes: ["a/b", "a/b"], maxBytes: 1 }), "mediaTypes must be"],
    ["no options", () => s.binary(undefined as never), "needs { mediaTypes"],
    ["maxBytes 0", () => s.binary({ mediaTypes: ["a/b"], maxBytes: 0 }), "positive integer"],
    ["an infinite maxBytes", () => s.binary({ mediaTypes: ["a/b"], maxBytes: Infinity }), "positive integer"],
    ["a lengthRequired that is not a boolean", () => s.binary({ ...raw, lengthRequired: 1 as never }), "lengthRequired must be"],
    ["another tooLarge status", () => s.binary({ ...raw, tooLarge: 422 as never }), "tooLarge must be"],
    ["an any-type output", () => define({ output: s.binary({ mediaTypes: ["*/*"], maxBytes: 1 }) }), "names its media types"],
    ["an output that requires a length", () => define({ output: s.binary({ ...raw, lengthRequired: true }) }), "names its media types"],
    ["an output with a tooLarge status", () => define({ output: s.text({ ...raw, tooLarge: 400 }) }), "names its media types"],
    ["an undiscriminated oneOf", () => s.oneOf("", [card, bank] as never), "undiscriminated"],
    ["one branch", () => s.oneOf("kind", [card] as never), "2 to 64 branches"],
    ["a branch that is not an object", () => s.oneOf("kind", [card, s.string()] as never), "must be an object schema"],
    ["a nullable branch", () => s.oneOf("kind", [card, bank.nullable()] as never), "must be an object schema"],
    ["a branch that is a copy", () => s.oneOf("kind", [card, { ...bank }] as never), "made with contractSchema"],
    ["a branch without the discriminator", () => s.oneOf("kind", [card, s.object({ iban: s.string() })] as never), "needs the required property"],
    ["an optional discriminator", () => s.oneOf("kind", [card, s.object({ kind: s.enum(["b"]).optional() })] as never), "needs the required property"],
    ["a nullable discriminator", () => s.oneOf("kind", [card, s.object({ kind: s.enum(["b"]).nullable() })] as never), "needs the required property"],
    ["a string discriminator", () => s.oneOf("kind", [card, s.object({ kind: s.string() })] as never), "needs the required property"],
    ["a value two branches share", () => s.oneOf("kind", [card, s.object({ kind: s.enum(["card"]) })]), "would not name one"],
    ["a nullable oneOf", () => s.oneOf("kind", [card, bank]).nullable(), "cannot be nullable"],
    ["set-cookie", () => define({ responseHeaders: { "Set-Cookie": s.string() } }), "owns it"],
    ["x-request-id", () => define({ responseHeaders: { "X-Request-Id": s.string() } }), "owns it"],
    ["etag", () => define({ responseHeaders: { ETag: s.string() } }), "owns it"],
    ["retry-after", () => define({ responseHeaders: { "retry-after": s.integer() } }), "owns it"],
    ["a CORS header", () => define({ responseHeaders: { "access-control-allow-origin": s.string() } }), "owns it"],
    ["a framework header", () => define({ responseHeaders: { "x-xonava-read-source": s.string() } }), "owns it"],
    ["a header name with a space", () => define({ responseHeaders: { "a b": s.string() } }), "not a valid header name"],
    ["a header declared twice", () => define({ responseHeaders: { "x-a": s.string(), "X-A": s.string() } }), "twice"],
    ["an object header", () => define({ responseHeaders: { "x-a": s.object({}) } }), "must be a scalar"],
    ["a nullable header", () => define({ responseHeaders: { "x-a": s.string().nullable() } }), "cannot be nullable"],
    ["a header that is no schema", () => define({ responseHeaders: { "x-a": "string" } }), "made with contractSchema"],
    ["headers that are not a record", () => define({ responseHeaders: [] }), "must be a record"],
  ])("refuses %s", (_name, declare, message) => {
    expect(declare).toThrow(ConfigurationError)
    expect(declare).toThrow(message)
  })

  it("does not compile a body kind as a JSON schema", () => {
    expect(() => compileContractSchema(s.binary(raw), "x")).toThrow("only a contract's body or output")
  })
})

describe("the errors a body that is not JSON implies", () => {
  const codes = (contract: RouteContract) => Object.fromEntries(routeErrorShapes(routeErrorContext(contract)).map((shape) => [shape.status, shape.codes]))

  it("is 413 and 415 as declared, and never INVALID_JSON", () => {
    const strict = codes(define({ body: s.binary(raw) }))
    expect(strict[413]).toEqual(["REQUEST_BODY_TOO_LARGE"])
    expect(strict[415]).toEqual(["UNSUPPORTED_MEDIA_TYPE"])
    expect(strict[400]).toEqual(["VALIDATION_ERROR"])
    const loose = codes(define({ body: s.binary({ mediaTypes: ["*/*"], maxBytes: 1, tooLarge: 400 }) }))
    expect(loose[413]).toBeUndefined()
    expect(loose[415]).toBeUndefined()
  })
})

const request = (query: string) => new Request(`https://x.test/x${query}`)
const post = (body: BodyInit | undefined, headers: Record<string, string> = {}) =>
  new Request("https://x.test/x", { method: "POST", headers, ...(body === undefined ? {} : { body, duplex: "half" }) } as RequestInit)

describe("readRouteQuery", () => {
  const contract = get({ query: { a: s.array(s.integer(), { minItems: 1, maxItems: 2 }), b: s.string().optional(), c: s.array(s.boolean(), { maxItems: 2 }).optional() } })

  it("reads typed values, a single one as an array of one, and leaves out what is absent or undeclared", () => {
    expect(readRouteQuery(contract, request("?a=1&other=2"))).toEqual({ a: [1] })
    expect(readRouteQuery(contract, request("?a=1&a=2&b=x&c=true&c=false"))).toEqual({ a: [1, 2], b: "x", c: [true, false] })
  })

  it.each([
    ["", "is required"], ["?a=1&a=2&a=3", "does not match"], ["?a=x", "does not match"], ["?a=1.5", "does not match"], ["?a=1&b=1&b=2", "Duplicate query parameter: b"], ["?a=1&x=1&x=2", "Duplicate query parameter: x"],
  ])("refuses %j", (query, message) => {
    expect(() => readRouteQuery(contract, request(query))).toThrow(ValidationError)
    expect(() => readRouteQuery(contract, request(query))).toThrow(message)
  })

  it("says where the value is wrong", () => {
    expect(() => readRouteQuery(contract, request("?a=1&a=x"))).toThrow(expect.objectContaining({ details: [{ code: "invalid", path: "a[1]", message: "expected integer, received string" }] }))
  })

  it("takes only a contract that defineRouteContract made", () => {
    for (const forged of [{ ...contract }, JSON.parse(JSON.stringify(contract)) as unknown, {}]) {
      expect(() => readRouteQuery(forged as never, request("?a=1"))).toThrow("cast is refused")
    }
  })
})

describe("readRouteBody", () => {
  const union = define({ body: s.oneOf("kind", [card, bank]) })
  const json = { "content-type": "application/json" }

  it("validates a JSON body by its discriminator", async () => {
    await expect(readRouteBody(union, post('{"kind":"iban","iban":"x"}', json))).resolves.toEqual({ kind: "iban", iban: "x" })
    await expect(readRouteBody(union, post('{"kind":"iban","last4":"x"}', json))).rejects.toThrow(ValidationError)
    await expect(readRouteBody(union, post(undefined))).rejects.toThrow("A request body is required")
    await expect(readRouteBody(union, post("{}", { "content-type": "text/plain" }))).rejects.toThrow(UnsupportedMediaTypeError)
    await expect(readRouteBody(union, post("{", json))).rejects.toMatchObject({ code: "INVALID_JSON" })
    await expect(readRouteBody(union, post('{"kind":"iban","iban":"x"}', json), { maxJsonBytes: 4 })).rejects.toThrow(RequestBodyTooLargeError)
  })

  it("reads text of a declared media type, bounded and as UTF-8", async () => {
    const text = define({ body: s.text({ mediaTypes: ["text/csv"], maxBytes: 8 }) })
    const csv = { "content-type": "text/csv" }
    await expect(readRouteBody(text, post("a,é", { "content-type": 'text/csv; charset="UTF-8"' }))).resolves.toBe("a,é")
    await expect(readRouteBody(text, post(undefined, csv))).resolves.toBe("")
    await expect(readRouteBody(text, post("a", { "content-type": "text/plain" }))).rejects.toThrow("must be text/csv")
    await expect(readRouteBody(text, post(new Uint8Array([97])))).rejects.toThrow(UnsupportedMediaTypeError)
    await expect(readRouteBody(text, post("a", { "content-type": "text/csv; charset=latin1" }))).rejects.toThrow("must be UTF-8")
    await expect(readRouteBody(text, post(new Uint8Array([0xff]), csv))).rejects.toThrow("not valid UTF-8")
    await expect(readRouteBody(text, post("123456789", csv))).rejects.toThrow(RequestBodyTooLargeError)
    await expect(readRouteBody(text, post("a", { ...csv, "content-length": "9" }))).rejects.toThrow(RequestBodyTooLargeError)
  })

  it("returns bytes as a stream that fails past the limit, the way the route declares", async () => {
    const size = async (stream: unknown) => (await new Response(stream as ReadableStream).arrayBuffer()).byteLength
    const strict = define({ body: s.binary(raw) })
    const csv = { "content-type": "text/csv" }
    expect(await size(await readRouteBody(strict, post("12345678", csv)))).toBe(8)
    expect(await size(await readRouteBody(strict, post(undefined, csv)))).toBe(0)
    await expect(size(await readRouteBody(strict, post("123456789", csv)))).rejects.toThrow(RequestBodyTooLargeError)
    const counted = define({ body: s.binary({ mediaTypes: ["*/*"], maxBytes: 8, lengthRequired: true, tooLarge: 400 }) })
    await expect(readRouteBody(counted, post("1"))).rejects.toThrow("Content-Length is required")
    await expect(readRouteBody(counted, post("1", { "content-length": "x" }))).rejects.toThrow("Content-Length is required")
    await expect(readRouteBody(counted, post("1", { "content-length": "9" }))).rejects.toThrow(ValidationError)
    await expect(size(await readRouteBody(counted, post("123456789", { "content-length": "1" })))).rejects.toThrow("larger than 8 bytes")
  })

  it("refuses a consumed body, a route without a body and a forged contract", async () => {
    const used = post("1", { "content-type": "text/csv" })
    await used.text()
    await expect(readRouteBody(define({ body: s.binary(raw) }), used)).rejects.toThrow("consumed before the handler")
    await expect(readRouteBody(define({}), post("1"))).rejects.toThrow("takes no body")
    await expect(readRouteBody({ ...union }, post("1"))).rejects.toThrow("cast is refused")
  })
})

const document = (contract: RouteContract): OpenApiDocument =>
  generateOpenApiDocument({ resources: [], operations: [contract] }, { title: "T", version: "1", securitySchemes: { k: { type: "http", scheme: "bearer" } } })

describe("the document", () => {
  it("states array parameters, raw content, empty responses, the discriminator and headers", () => {
    const doc = document(define({
      query: { a: s.array(s.string(), { maxItems: 2 }).optional(), b: s.string().optional() },
      body: s.binary({ mediaTypes: ["text/csv", "a/b"], maxBytes: 8 }),
      output: s.empty(), successStatus: 204, responseHeaders: { "x-b": s.integer().optional(), "x-a": s.string() },
    }))
    const operation = doc.paths["/x"]!.post!
    expect(operation.parameters).toEqual([
      { name: "a", in: "query", required: false, style: "form", explode: true, schema: { type: "array", items: { type: "string" }, maxItems: 2 } },
      { name: "b", in: "query", required: false, schema: { type: "string" } },
    ])
    const media = { "x-xonava-content": "binary", "x-xonava-max-bytes": 8 }
    expect(operation.requestBody).toEqual({ required: true, content: { "a/b": media, "text/csv": media } })
    const success = (operation.responses as Record<string, Record<string, unknown>>)["204"]!
    expect(success).not.toHaveProperty("content")
    expect(success.headers).toMatchObject({ "x-a": { required: true, schema: { type: "string" } }, "x-b": { required: false, schema: { type: "integer" } }, "x-request-id": { required: true } })
    const oneOf = document(define({ output: s.oneOf("kind", [card, bank]) })).paths["/x"]!.post!.responses as Record<string, { content: Record<string, { schema: Record<string, unknown> }> }>
    expect(oneOf["200"]!.content["application/json"]!.schema).toMatchObject({ discriminator: { propertyName: "kind" }, oneOf: [{ type: "object" }, { type: "object" }] })
  })

  it("refuses an example for a body that is not JSON", () => {
    expect(() => document(define({ body: s.text(raw), examples: [{ name: "a", request: { body: "x" } }] }))).toThrow("takes no JSON body")
    expect(() => document(define({ output: s.text(raw), examples: [{ name: "a", response: "x" }] }))).toThrow("answers no JSON body")
  })
})

describe("comparing documents", () => {
  const changes = (before: Record<string, unknown>, after: Record<string, unknown>) =>
    diffOpenApiDocuments(document(define(before)), document(define(after))).changes.map((change) => `${change.kind} ${change.code}`)
  const array = (options: { minItems?: number; maxItems: number }) => ({ query: { a: s.array(s.string(), options).optional() } })
  const text = (mediaTypes: readonly [string, ...string[]], maxBytes = 8, extra: object = {}) => s.text({ mediaTypes, maxBytes, ...extra })

  it("classifies array parameters", () => {
    expect(changes(array({ maxItems: 3 }), array({ maxItems: 2 }))).toEqual(["breaking maxItems-tightened"])
    expect(changes(array({ maxItems: 2 }), array({ maxItems: 3 }))).toEqual(["additive maxItems-loosened"])
    const scalar = { query: { a: s.string().optional() } }
    expect(changes(scalar, array({ maxItems: 3 }))).toEqual(["additive parameter-made-array"])
    expect(changes(scalar, array({ minItems: 2, maxItems: 3 }))).toEqual(["breaking parameter-made-array"])
    expect(changes(array({ maxItems: 3 }), scalar)).toEqual(["breaking parameter-made-scalar"])
    const base = document(define(array({ maxItems: 3 })))
    const next = structuredClone(base) as never as { paths: Record<string, { post: { parameters: Record<string, unknown>[] } }> }
    next.paths["/x"]!.post.parameters[0]!.explode = false
    expect(diffOpenApiDocuments(base, next as never).breaking.map((change) => change.code)).toEqual(["parameter-serialization-changed"])
  })

  it("classifies media types by direction", () => {
    expect(changes({ body: text(["a/b", "c/d"]) }, { body: text(["a/b"]) })).toEqual(["breaking request-media-type-removed"])
    expect(changes({ body: text(["a/b"]) }, { body: text(["a/b", "c/d"]) })).toEqual(["additive request-media-type-added"])
    expect(changes({ body: s.binary({ mediaTypes: ["a/b"], maxBytes: 8 }) }, { body: s.binary({ mediaTypes: ["*/*"], maxBytes: 8 }) })).toEqual(["additive request-media-type-added", "breaking response-removed"])
    expect(changes({ output: text(["a/b", "c/d"]) }, { output: text(["a/b"]) })).toEqual(["breaking response-media-type-removed"])
    expect(changes({ output: text(["a/b"]) }, { output: text(["a/b", "c/d"]) })).toEqual(["breaking response-media-type-added"])
    expect(changes({ output: s.empty() }, { output: s.object({}) })).toEqual(["breaking response-media-type-added"])
    expect(changes({ output: text(["a/b"]) }, { output: s.binary({ mediaTypes: ["a/b"], maxBytes: 8 }) })).toContain("breaking response-content-kind-changed")
  })

  it("classifies size limits and the declared length", () => {
    expect(changes({ body: text(["a/b"], 8) }, { body: text(["a/b"], 4) })).toEqual(["breaking max-bytes-lowered"])
    expect(changes({ body: text(["a/b"], 4) }, { body: text(["a/b"], 8) })).toEqual(["additive max-bytes-raised"])
    expect(changes({ output: text(["a/b"], 8) }, { output: text(["a/b"], 4) })).toEqual(["additive max-bytes-lowered"])
    expect(changes({ output: text(["a/b"], 4) }, { output: text(["a/b"], 8) })).toEqual(["breaking max-bytes-raised"])
    expect(changes({ body: text(["a/b"]) }, { body: text(["a/b"], 8, { lengthRequired: true }) })).toEqual(["breaking request-length-required"])
    expect(changes({ body: text(["a/b"], 8, { lengthRequired: true }) }, { body: text(["a/b"]) })).toEqual(["additive request-length-optional"])
  })

  it("classifies response headers", () => {
    const headers = (value: Record<string, unknown>) => ({ responseHeaders: value })
    expect(changes({}, headers({ "x-a": s.string() }))).toEqual(["additive response-header-added"])
    expect(changes(headers({ "x-a": s.string() }), {})).toEqual(["breaking response-header-removed"])
    expect(changes(headers({ "x-a": s.string() }), headers({ "x-a": s.string().optional() }))).toEqual(["breaking response-header-made-optional"])
  })

  it("matches oneOf branches by their discriminator values, per direction", () => {
    const two = s.oneOf("kind", [card, bank])
    const three = s.oneOf("kind", [cash, card, bank])
    expect(changes({ body: two }, { body: three })).toEqual(["additive oneOf-alternative-added"])
    expect(changes({ body: three }, { body: two })).toEqual(["breaking oneOf-alternative-removed"])
    expect(changes({ output: two }, { output: three })).toEqual(["breaking oneOf-alternative-added"])
    expect(changes({ output: three }, { output: two })).toEqual(["additive oneOf-alternative-removed"])
    // Branches that stay are compared with each other, whatever their order.
    expect(changes({ body: two }, { body: s.oneOf("kind", [bank, card]) })).toEqual([])
    const noted = s.oneOf("kind", [s.object({ kind: s.enum(["card"]), last4: s.string(), note: s.string() }), bank])
    expect(changes({ body: two }, { body: noted })).toEqual(["breaking required-property-added"])
    const other = s.oneOf("type", [s.object({ type: s.enum(["a"]) }), s.object({ type: s.enum(["b"]) })])
    expect(changes({ body: two }, { body: other })).toContain("breaking discriminator-changed")
  })
})
