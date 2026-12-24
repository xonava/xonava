import { describe, expect, expectTypeOf, it } from "vitest"
import { contractSchema as s } from "../../openapi/contractSchema"
import { defineRouteContract } from "../../openapi/routeContract"
import { createOperationClient, CrudClientMisuseError, CrudClientTransportError, type OperationInput } from "../index"
import { fakeFetch, json } from "./clientFixtures"

const card = s.object({ kind: s.enum(["card"]), last4: s.string() })
const bank = s.object({ kind: s.enum(["iban", "sepa"]), iban: s.string() })
const contracts = {
  list: defineRouteContract({
    operationId: "c.list", method: "GET", path: "/list",
    query: { tag: s.array(s.enum(["a", "b"]), { minItems: 1, maxItems: 2 }), n: s.array(s.integer(), { maxItems: 2 }).optional() },
    output: s.object({}), responseHeaders: { "x-total": s.integer(), "x-next": s.string().optional() },
  }),
  pay: defineRouteContract({ operationId: "c.pay", method: "POST", path: "/pay", idempotency: "forbidden", body: s.oneOf("kind", [card, bank]), output: s.oneOf("kind", [card, bank]) }),
  drop: defineRouteContract({ operationId: "c.drop", method: "DELETE", path: "/drop", idempotency: "forbidden", output: s.empty(), successStatus: 204 }),
  text: defineRouteContract({ operationId: "c.text", method: "POST", path: "/text", idempotency: "forbidden", body: s.text({ mediaTypes: ["text/csv"], maxBytes: 4 }), output: s.text({ mediaTypes: ["text/csv"], maxBytes: 4 }) }),
  two: defineRouteContract({ operationId: "c.two", method: "POST", path: "/two", idempotency: "forbidden", body: s.binary({ mediaTypes: ["a/b", "c/d"], maxBytes: 4 }), output: s.binary({ mediaTypes: ["a/b"], maxBytes: 4 }) }),
  any: defineRouteContract({ operationId: "c.any", method: "POST", path: "/any", idempotency: "forbidden", body: s.binary({ mediaTypes: ["*/*"], maxBytes: 4, lengthRequired: true }), output: s.empty() , successStatus: 202 }),
}

const answer = (body: BodyInit | null, type?: string, status = 200) => new Response(body, { status, headers: type === undefined ? {} : { "content-type": type } })
function client(response: Response) {
  const fake = fakeFetch(() => response.clone())
  return { api: createOperationClient(contracts, { baseUrl: "https://api.test", fetch: fake.fetch }), requests: fake.requests }
}

describe("array parameters and discriminated unions", () => {
  it("repeats the name, and sends no parameter for an empty optional array", async () => {
    const { api, requests } = client(json({}, 200, { "x-total": "3" }))
    await api.list({ query: { tag: ["a", "b"], n: [] } })
    await api.list({ query: { tag: ["b"], n: [1, 2] } })
    expect(requests.map((request) => request.url)).toEqual(["https://api.test/list?tag=a&tag=b", "https://api.test/list?tag=b&n=1&n=2"])
    await expect(api.list({ query: { tag: [] } })).rejects.toThrow(CrudClientMisuseError)
    await expect(api.list({ query: { tag: ["a", "a", "b"] } })).rejects.toThrow("more than 2 items")
    await expect(api.list({ query: { tag: "a" as never } })).rejects.toThrow("expected array")
    expect(requests).toHaveLength(2)
  })

  it("types the declared headers and reads them from their text", async () => {
    const result = await client(json({}, 200, { "x-total": "3", "x-next": "n" })).api.list({ query: { tag: ["a"] } })
    if (!result.ok) throw new Error(result.error.code)
    expect(result.responseHeaders).toEqual({ "x-total": 3, "x-next": "n" })
    expectTypeOf(result.responseHeaders).toEqualTypeOf<{ "x-total": number; "x-next"?: string }>()
    for (const headers of [{}, { "x-total": "many" }]) {
      await expect(client(json({}, 200, headers)).api.list({ query: { tag: ["a"] } })).rejects.toThrow("without the response headers")
    }
  })

  it("validates the branch the discriminator names before sending, and types the union", async () => {
    const { api, requests } = client(json({ kind: "card", last4: "1" }))
    const result = await api.pay({ body: { kind: "sepa", iban: "x" } })
    await expect(api.pay({ body: { kind: "card", iban: "x" } as never })).rejects.toThrow('missing required property "last4"')
    expect(requests).toHaveLength(1)
    if (!result.ok) throw new Error(result.error.code)
    if (result.data.kind === "card") expectTypeOf(result.data.last4).toEqualTypeOf<string>()
    else expectTypeOf(result.data).toEqualTypeOf<{ kind: "iban" | "sepa"; iban: string }>()
    expectTypeOf(result.data).not.toBeAny()
    await expect(client(json([])).api.pay({ body: { kind: "card", last4: "1" } })).rejects.toThrow(CrudClientTransportError)
  })
})

describe("bodies that are not JSON", () => {
  it("answers an empty success as data undefined, and refuses a body there", async () => {
    const result = await client(answer(null, undefined, 204)).api.drop()
    expect(result).toMatchObject({ ok: true, status: 204, data: undefined })
    if (result.ok) expectTypeOf(result.data).toEqualTypeOf<undefined>()
    await expect(client(answer("x", undefined, 202)).api.any({ body: new Uint8Array(1) })).rejects.toThrow("where the route declares none")
  })

  it("sends text with its media type and reads text, bounded and strict", async () => {
    const { api, requests } = client(answer("a,b", "text/csv; charset=utf-8"))
    const result = await api.text({ body: "x,y" })
    expect(result).toMatchObject({ ok: true, data: "a,b" })
    expect(requests[0]!.body).toBe("x,y")
    expect(requests[0]!.headers.get("content-type")).toBe("text/csv")
    expect(requests[0]!.headers.get("accept")).toBe("text/csv, application/json")
    await expect(api.text({ body: "12345" })).rejects.toThrow("5 bytes, more than the 4")
    await expect(api.text({ body: "ééé" })).rejects.toThrow("6 bytes")
    await expect(api.text({ body: new Uint8Array(1) as never })).rejects.toThrow("must be a string")
    await expect(client(answer("12345", "text/csv")).api.text({ body: "" })).rejects.toThrow(CrudClientTransportError)
    await expect(client(answer(new Uint8Array([0xff]), "text/csv")).api.text({ body: "" })).rejects.toThrow(CrudClientTransportError)
    await expect(client(answer("a", "text/plain")).api.text({ body: "" })).rejects.toThrow("media type the route does not declare")
  })

  it("asks for a content type when several are declared, and never sends an undeclared one", async () => {
    const { api, requests } = client(answer("ok", "a/b"))
    await api.two({ body: new Blob(["1"]), contentType: "c/d" })
    expect(requests[0]!.headers.get("content-type")).toBe("c/d")
    await expect(api.two({ body: new Blob(["1"]) } as never)).rejects.toThrow("contentType must be a/b or c/d")
    await expect(api.two({ body: new Blob(["1"]), contentType: "e/f" as never })).rejects.toThrow("contentType must be")
    await expect(api.two({ body: "1" as never, contentType: "a/b" })).rejects.toThrow("must be a Blob")
    await expect(api.two({ body: new ArrayBuffer(5), contentType: "a/b" })).rejects.toThrow("5 bytes")
    expectTypeOf<OperationInput<typeof contracts.two>["contentType"]>().toEqualTypeOf<"a/b" | "c/d">()
    expectTypeOf<OperationInput<typeof contracts.two>["body"]>().toEqualTypeOf<Blob | ArrayBuffer | Uint8Array | ReadableStream<Uint8Array>>()
    expectTypeOf<OperationInput<typeof contracts.text>>().toEqualTypeOf<{ readonly body: string; readonly contentType?: "text/csv" }>()
  })

  it("takes any type for */*, from the Blob, else octet-stream, and no stream where a length is needed", async () => {
    const { api, requests } = client(answer(null, undefined, 202))
    await api.any({ body: new Blob(["1"], { type: "x/y" }) })
    await api.any({ body: new Blob(["1"]) })
    await api.any({ body: new Uint8Array(1), contentType: "q/r" })
    expect(requests.map((request) => request.headers.get("content-type"))).toEqual(["x/y", "application/octet-stream", "q/r"])
    await expect(api.any({ body: new Blob([]).stream() as never })).rejects.toThrow("needs a Content-Length")
    expectTypeOf<OperationInput<typeof contracts.any>["body"]>().toEqualTypeOf<Blob | ArrayBuffer | Uint8Array>()
  })

  it("streams a request body within the limit, and returns the response body unread", async () => {
    let sent: RequestInit | undefined
    const api = createOperationClient(contracts, {
      baseUrl: "https://api.test",
      fetch: async (_url, init) => { sent = init; await new Response(init.body).arrayBuffer(); return answer("1234", "a/b") },
    })
    const stream = (text: string) => new Blob([text]).stream() as ReadableStream<Uint8Array>
    const result = await api.two({ body: stream("12"), contentType: "a/b" })
    expect((sent as RequestInit & { duplex?: string }).duplex).toBe("half")
    if (!result.ok) throw new Error(result.error.code)
    expectTypeOf(result.data).toEqualTypeOf<ReadableStream<Uint8Array>>()
    expect(await new Response(result.data).text()).toBe("1234")
    await expect(api.two({ body: stream("12345"), contentType: "a/b" })).rejects.toThrow("more than the 4 bytes")
    const large = await client(answer("12345", "a/b")).api.two({ body: new Uint8Array(1), contentType: "a/b" })
    if (!large.ok) throw new Error(large.error.code)
    await expect(new Response(large.data).text()).rejects.toThrow("more than the 4 bytes")
    const none = await client(answer(null, "a/b")).api.two({ body: new Uint8Array(1), contentType: "a/b" })
    if (none.ok) expect(await new Response(none.data).text()).toBe("")
  })

  it("decodes an error of a route that answers bytes as the envelope", async () => {
    const result = await client(json({ error: "no", code: "VALIDATION_ERROR" }, 400)).api.two({ body: new Uint8Array(1), contentType: "a/b" })
    expect(result).toMatchObject({ ok: false, status: 400, error: { code: "VALIDATION_ERROR" } })
    const other = await client(answer("x", "a/b", 201)).api.two({ body: new Uint8Array(1), contentType: "a/b" })
    expect(other).toMatchObject({ ok: false, error: { code: "UNEXPECTED_RESPONSE", details: "x" } })
  })
})
