import { describe, expect, it, vi } from "vitest"
import { z } from "zod"
import { ForbiddenError, UnauthorizedError } from "@xonava/core/domain"
import { createFetchHandler } from "../../fetch"
import { createHonoHandler } from "../../hono"
import { Hono } from "hono"
import type { FrameworkAdapterDeps, FrameworkRequestNormalization } from "../../server"
import { createFrameworkWriteHandler } from "../createFrameworkWriteHandler"
import { allowAllAbacBundle, allowAllModuleFacts, canonicalRequestNormalization, trustedSession } from "./canonicalRequest"
import { allowUnrestricted } from "./allowUnrestricted"
import { MODULE, testPersistence, type WriteHandlerArgs } from "./writeHandlerHarness"

// Audit H12: a caller who is unauthenticated, not admitted or rate limited is refused before the request body is read.

const session = () => canonicalRequestNormalization(trustedSession(), MODULE)

/** A body that records, and fails the test when, anything pulls it. */
function untouchable(headers: Record<string, string> = {}, method = "POST") {
  const pulled = vi.fn()
  const body = new ReadableStream<Uint8Array>({ pull: () => { pulled(); throw new Error("the body was read") } }, { highWaterMark: 0 })
  const request = new Request("https://example.test/items", { method, headers: { "content-type": "application/json", ...headers }, body, duplex: "half" } as RequestInit)
  return { request, pulled }
}

const json = (body: unknown, headers: Record<string, string> = {}) =>
  new Request("https://example.test/items", { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body) })

function build(options: {
  deps?: Partial<FrameworkAdapterDeps>
  normalization?: FrameworkRequestNormalization
  action?: string
  scope?: WriteHandlerArgs["scope"]
  rateLimit?: WriteHandlerArgs["rateLimit"]
  maxBodyBytes?: number
  limited?: boolean
} = {}) {
  const execute = vi.fn(async () => ({ ok: true }))
  const reportError = vi.fn()
  const assertValidCsrf = vi.fn<(request: Request) => void | Promise<void>>()
  const deps: FrameworkAdapterDeps = {
    assertValidCsrf,
    resolveAbacBundle: async ({ moduleKey }) => allowAllAbacBundle(moduleKey),
    resolveModuleAuthorizationFacts: allowAllModuleFacts,
    ...options.deps,
  }
  const inputs: unknown[] = []
  const handler = createFrameworkWriteHandler({
    adapterDeps: deps,
    requestNormalization: options.normalization ?? session(),
    scope: options.scope ?? { scope: "platform" },
    moduleKey: MODULE,
    action: options.action ?? "create",
    ...(options.action === "approve" ? { routeKey: "create" } : {}),
    validation: { body: z.object({ value: z.string() }), ...(options.maxBodyBytes === undefined ? {} : { maxBodyBytes: options.maxBodyBytes }) },
    skipCapabilityCheck: true,
    createPersistence: () => testPersistence(),
    runtimeCapabilities: { deferredExecution: true, cache: true },
    ...(options.rateLimit ? { rateLimit: options.rateLimit, getRateLimitStore: async () => ({ incrementAtomically: async () => ({ count: options.limited ? 100 : 1, resetAt: Date.now() + 1000 }) }) as never } : {}),
    definition: { key: `${MODULE}.create`, kind: "mutation", idempotency: { mode: "forbidden" }, authorization: allowUnrestricted, atomicity: { kind: "standard", mode: "required" }, execute } as never,
    resolveInput: async ({ validated }) => { inputs.push(validated.validatedBody); return {} },
  })
  return { handler, execute, reportError, assertValidCsrf, inputs }
}

const csrfRefusal = () => { throw new ForbiddenError("csrf") }
const noSession = (): FrameworkRequestNormalization => ({ ...session(), resolveTrustedSession: async () => undefined })

const refusals: Array<[string, number, () => ReturnType<typeof build>]> = [
  ["a caller without a session", 401, () => build({ normalization: noSession() })],
  ["a session resolver that refuses", 401, () => build({ normalization: { ...session(), resolveTrustedSession: async () => { throw new UnauthorizedError() } } })],
  ["a tenant or scope that is not admitted", 403, () => build({ normalization: { ...session(), resolveAdmissionEvidence: async () => { throw new ForbiddenError() } } })],
  ["a forged CSRF token", 403, () => build({ deps: { assertValidCsrf: csrfRefusal } })],
  ["a missing ABAC bundle", 403, () => build({ deps: { resolveAbacBundle: async () => null } })],
  ["a bundle that does not admit the module action", 403, () => build({ deps: { resolveAbacBundle: async () => allowAllAbacBundle("other.module") } })],
  ["a rate limited caller", 429, () => build({ limited: true, rateLimit: { config: { max: 1, timeWindow: 60_000 } as never } })],
]

describe("refusals that need no body", () => {
  it.each(refusals)("refuses %s without reading the body", async (_name, status, setup) => {
    const { handler, execute } = setup()
    const { request, pulled } = untouchable()
    const response = await handler(request)
    expect(response.status, await response.clone().text()).toBe(status)
    expect(pulled).not.toHaveBeenCalled()
    expect(request.bodyUsed).toBe(false)
    expect(execute).not.toHaveBeenCalled()
  })

  it.each(["create", "update", "delete", "approve"])("does so for the %s action", async (action) => {
    const { handler } = build({ action, normalization: noSession() })
    const { request, pulled } = untouchable({}, action === "delete" ? "DELETE" : "POST")
    expect((await handler(request)).status).toBe(401)
    expect(pulled).not.toHaveBeenCalled()
  })

  it.each([
    ["Fetch", async (handler: ReturnType<typeof build>["handler"], request: Request) => createFetchHandler(handler)(request)],
    ["Hono", async (handler: ReturnType<typeof build>["handler"], request: Request) => new Hono().post("/items", createHonoHandler(handler)).fetch(request)],
  ])("does so behind the %s adapter", async (_name, run) => {
    const { handler } = build({ normalization: noSession() })
    const { request, pulled } = untouchable()
    expect((await run(handler, request)).status).toBe(401)
    expect(pulled).not.toHaveBeenCalled()
  })

  it("refuses a declared length above the limit from the header, before any step sees the request", async () => {
    const resolveTrustedSession = vi.fn(async () => undefined)
    const { handler, assertValidCsrf } = build({ normalization: { ...session(), resolveTrustedSession }, maxBodyBytes: 4 })
    const { request, pulled } = untouchable({ "content-length": "999" })
    expect((await handler(request)).status).toBe(413)
    expect(pulled).not.toHaveBeenCalled()
    expect(resolveTrustedSession).not.toHaveBeenCalled()
    expect(assertValidCsrf).not.toHaveBeenCalled()
  })

  it("still reads and validates the body of an admitted caller", async () => {
    const { handler, inputs } = build()
    expect((await handler(json({ value: 1 }))).status).toBe(400)
    expect((await handler(json({ value: "ok" }))).status).toBe(200)
    expect(inputs).toEqual([{ value: "ok" }])
  })
})

/** The session token travels in the body, as an application resolver may expect. */
function bodySession(read: (request: Request) => Promise<{ token?: string }>, declared: boolean): FrameworkRequestNormalization {
  const base = session()
  return {
    ...base,
    ...(declared ? { readsRequestBody: true } : {}),
    resolveTrustedSession: async ({ request, route }) => (await read(request)).token === "t-1" ? base.resolveTrustedSession({ request, route }) : undefined,
  }
}

describe("steps that read the body", () => {
  it.each([
    ["through a clone", (request: Request) => request.clone().json() as Promise<{ token?: string }>],
    ["from the request itself", (request: Request) => request.json() as Promise<{ token?: string }>],
  ])("keeps a declared session resolver working when it reads %s", async (_name, read) => {
    const { handler, inputs } = build({ normalization: bodySession(read, true) })
    expect((await handler(json({ value: "ok", token: "t-1" }))).status).toBe(200)
    expect((await handler(json({ value: "ok", token: "no" }))).status).toBe(401)
    expect(inputs).toEqual([{ value: "ok" }])
  })

  it("bounds the body before a declared resolver sees it", async () => {
    const read = vi.fn(async () => ({ token: "t-1" }))
    const { handler } = build({ normalization: bodySession(read, true), maxBodyBytes: 4 })
    expect((await handler(json({ value: "ok" }))).status).toBe(413)
    expect(read).not.toHaveBeenCalled()
  })

  it("fails closed, saying why, when an undeclared resolver consumed the body", async () => {
    const reportError = vi.fn()
    const { handler, execute } = build({ normalization: bodySession((request) => request.json() as Promise<{ token?: string }>, false) })
    const response = await createFetchHandler(handler, { reportError })(json({ value: "ok", token: "t-1" }))
    expect(response.status).toBe(500)
    expect(String((reportError.mock.calls[0]?.[0] as Error).message)).toContain("readsRequestBody")
    expect(execute).not.toHaveBeenCalled()
  })
})

describe("CSRF in the new order", () => {
  const headerCheck = (request: Request) => { if (request.headers.get("x-csrf") !== "c-1") throw new ForbiddenError("csrf") }
  const bodyCheck = async (request: Request) => {
    const body = await request.clone().json() as { csrf?: string }
    if (body.csrf !== "c-1") throw new ForbiddenError("csrf")
  }

  it.each([
    ["missing", {}],
    ["wrong", { "x-csrf": "no" }],
  ])("refuses a %s header token before the body is read", async (_name, headers: Record<string, string>) => {
    const { handler, execute } = build({ deps: { assertValidCsrf: headerCheck } })
    const { request, pulled } = untouchable(headers)
    expect((await handler(request)).status).toBe(403)
    expect(pulled).not.toHaveBeenCalled()
    expect(execute).not.toHaveBeenCalled()
  })

  it("accepts a valid header token", async () => {
    const { handler } = build({ deps: { assertValidCsrf: headerCheck } })
    expect((await handler(json({ value: "ok" }, { "x-csrf": "c-1" }))).status).toBe(200)
  })

  it("checks a declared body token, leaving the handler its body", async () => {
    const { handler, inputs, execute } = build({ deps: { assertValidCsrf: bodyCheck, csrfReadsRequestBody: true } })
    expect((await handler(json({ value: "ok", csrf: "c-1" }))).status).toBe(200)
    expect(inputs).toEqual([{ value: "ok" }])
    for (const body of [{ value: "ok" }, { value: "ok", csrf: "no" }]) expect((await handler(json(body))).status).toBe(403)
    expect(execute).toHaveBeenCalledOnce()
  })

  it("keeps a declared body token check working when it consumes the request", async () => {
    const consume = async (request: Request) => { if (((await request.json()) as { csrf?: string }).csrf !== "c-1") throw new ForbiddenError("csrf") }
    const { handler } = build({ deps: { assertValidCsrf: consume, csrfReadsRequestBody: true } })
    expect((await handler(json({ value: "ok", csrf: "c-1" }))).status).toBe(200)
  })

  it("fails closed when an undeclared check consumed the body", async () => {
    const consume = async (request: Request) => { await request.json() }
    const { handler, execute } = build({ deps: { assertValidCsrf: consume } })
    expect((await handler(json({ value: "ok" }))).status).toBe(500)
    expect(execute).not.toHaveBeenCalled()
  })

  it("awaits a check that refuses by rejecting", async () => {
    const { handler, execute } = build({ deps: { assertValidCsrf: async () => { throw new ForbiddenError("csrf") } } })
    expect((await handler(json({ value: "ok" }))).status).toBe(403)
    expect(execute).not.toHaveBeenCalled()
  })

  it("answers a forged request the same whether or not the caller has a session with an anonymous-capable route", async () => {
    // The route admits an anonymous principal, so only the order of the two checks separates the callers.
    const observe = async (normalization: FrameworkRequestNormalization) => {
      const { handler } = build({ normalization, deps: { assertValidCsrf: csrfRefusal } })
      const { request, pulled } = untouchable()
      const response = await handler(request)
      expect(pulled).not.toHaveBeenCalled()
      const { error, code } = await response.json() as { error: string; code: string }
      return { status: response.status, error, code }
    }
    expect(await observe(session())).toEqual({ status: 403, error: "Forbidden", code: "FORBIDDEN" })
    // Without a session on a route that requires one, 0.9 already answered 401 (for a valid body); nothing more is shown.
    expect((await observe(noSession())).status).toBe(401)
  })

  it("runs the check for every non-public scope and never for a public one", async () => {
    const open = build({ scope: { scope: "public", csrfRequired: false } })
    await open.handler(json({ value: "ok" }))
    expect(open.assertValidCsrf).not.toHaveBeenCalled()
    const closed = build()
    await closed.handler(json({ value: "ok" }))
    expect(closed.assertValidCsrf).toHaveBeenCalledOnce()
  })
})

/** A body of `chunks` 8-byte chunks with no declared length, counting how many were pulled. */
function streamedBody(chunks: number, headers: Record<string, string> = {}) {
  const pulled = vi.fn()
  let sent = 0
  const body = new ReadableStream<Uint8Array>({ pull(controller) { pulled(); if (sent++ < chunks) controller.enqueue(new TextEncoder().encode("xxxxxxxx")); else controller.close() } }, { highWaterMark: 0 })
  return { request: new Request("https://example.test/items", { method: "POST", headers: { "content-type": "application/json", ...headers }, body, duplex: "half" } as RequestInit), pulled }
}

describe.each([
  ["Fetch", async (handler: ReturnType<typeof build>["handler"], request: Request) => createFetchHandler(handler)(request)],
  ["Hono", async (handler: ReturnType<typeof build>["handler"], request: Request) => new Hono().post("/items", createHonoHandler(handler)).fetch(request)],
])("an undeclared step that reads the body behind the %s adapter", (_name, run) => {
  const reads: Array<[string, (request: Request) => Promise<unknown>]> = [
    ["a clone's text", (request) => request.clone().text()],
    ["a clone's JSON", (request) => request.clone().json()],
    ["a clone's stream", (request) => new Response(request.clone().body).arrayBuffer()],
    ["a clone of a clone", (request) => request.clone().clone().arrayBuffer()],
    ["its own text", (request) => request.text()],
    ["its own bytes", (request) => request.arrayBuffer()],
    ["its own blob", (request) => request.blob()],
    ["its own stream", (request) => new Response(request.body).arrayBuffer()],
  ]

  it.each(reads)("stops %s at the route's limit when no length is declared", async (_read, read) => {
    const failure = vi.fn()
    const assertValidCsrf = async (request: Request) => { try { await read(request) } catch (error) { failure(error); throw error } }
    const { handler, execute } = build({ deps: { assertValidCsrf }, maxBodyBytes: 20 })
    const { request, pulled } = streamedBody(1000)
    const response = await run(handler, request)
    expect(response.status).toBe(413)
    expect(failure).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ code: "REQUEST_BODY_TOO_LARGE" }))
    expect(pulled.mock.calls.length).toBeLessThanOrEqual(4)
    expect(execute).not.toHaveBeenCalled()
  })

  it("is not called for a declared length above the limit", async () => {
    const assertValidCsrf = vi.fn(async (request: Request) => { await request.clone().text() })
    const { handler } = build({ deps: { assertValidCsrf }, maxBodyBytes: 20 })
    const { request, pulled } = streamedBody(1000, { "content-length": "8000" })
    expect((await run(handler, request)).status).toBe(413)
    expect(assertValidCsrf).not.toHaveBeenCalled()
    expect(pulled).not.toHaveBeenCalled()
  })

  it("still refuses when the check swallows the failure", async () => {
    const { handler, execute } = build({ deps: { assertValidCsrf: async (request: Request) => { await request.clone().text().catch(() => "") } }, maxBodyBytes: 20 })
    expect((await run(handler, streamedBody(1000).request)).status).toBe(413)
    expect(execute).not.toHaveBeenCalled()
  })

  it("leaves a body within the limit intact, on the same request object", async () => {
    const seen: Request[] = []
    const assertValidCsrf = async (request: Request) => { seen.push(request); await request.clone().text() }
    const { handler, inputs } = build({ deps: { assertValidCsrf }, maxBodyBytes: 64 })
    const original = new Request("https://example.test/items", { method: "POST", headers: { "content-type": "application/json" }, body: new Response(JSON.stringify({ value: "ok" })).body, duplex: "half" } as RequestInit)
    expect((await run(handler, original)).status).toBe(200)
    expect(seen).toEqual([original])
    expect(seen[0]).toBe(original)
    expect(inputs).toEqual([{ value: "ok" }])
  })
})

describe("the body limit of one route", () => {
  it("is refused at startup when it would not limit anything", () => {
    for (const maxBodyBytes of [Number.NaN, Number.POSITIVE_INFINITY, -1, 1.5, 2 ** 30 + 1]) expect(() => build({ maxBodyBytes })).toThrow(/validation\.maxBodyBytes must be a whole number from 0 to 1073741824 \(default 1048576\).*Fix:/)
    for (const maxBodyBytes of [0, 2 ** 30]) expect(() => build({ maxBodyBytes })).not.toThrow()
  })
})
