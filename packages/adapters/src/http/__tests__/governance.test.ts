import { describe, expect, expectTypeOf, it } from "vitest"
import { createOperationClient } from "../../client/createOperationClient"
import { ConfigurationError, encodeExecutionScopeId, ForbiddenError, freezeRequestContext, type RequestContext, UnauthorizedError } from "@xonava/core/domain"
import { createGovernanceManagement, type GovernanceAction } from "@xonava/core/governance"
import { createOperationServices } from "@xonava/core/operation"
import type { SemanticAtomicBatchProvider } from "@xonava/core/persistence"
import { createInMemoryApprovalProvider, createInMemoryGovernanceRequestStore, createInMemoryLegalHoldStore } from "@xonava/testing"
import { generateOpenApiDocument, createGovernanceRouteContracts } from "../../openapi"
import { createGovernanceHandlers } from "../governance"

const NOW = "2026-01-01T00:00:00.000Z"
function context(userId: string): RequestContext {
  const principal = { id: userId, kind: "human" as const, authentication: { kind: "authenticated" as const, method: "session", authenticatedAt: NOW } }
  const identity = { actor: principal, subject: principal }
  const scope = { kind: "tenant", tenantId: "t1" } as const
  const scopeId = encodeExecutionScopeId(scope)
  return freezeRequestContext({
    requestId: "r", correlationId: "c", identity, scope, scopeId,
    authority: { identity, correlationId: "c", grant: { grantId: "g", source: { kind: "route", routeKey: "governance" }, target: { scope, scopeId }, purpose: "test", reason: "test", issuedAt: NOW, policy: { policyKey: "test", policyVersion: 1, policyDigest: "test", evaluatedAt: NOW, authorizationModel: "snapshot" }, delegationChain: [], impersonation: { kind: "none" } } },
    route: { routeKey: "governance", operationKey: "governance", definitionVersion: 1 },
    signal: new AbortController().signal,
  }, new Date(NOW))
}

function setup(allowed: (action: GovernanceAction) => boolean = () => true) {
  const backing = createInMemoryApprovalProvider()
  const provider = backing.persistence as SemanticAtomicBatchProvider
  const reported: unknown[] = []
  let failing: Error | undefined
  const csrf: string[] = []
  const management = createGovernanceManagement({
    provider, holds: createInMemoryLegalHoldStore(provider), requests: createInMemoryGovernanceRequestStore(provider),
    environment: { runtimeCapabilities: { deferredExecution: false, cache: false }, services: createOperationServices(), auditSinkFactory: backing.auditSinkFactory },
    authorize: ({ action }) => { if (failing) throw failing; return allowed(action) },
  })
  const handlers = createGovernanceHandlers({
    management,
    resolveContext: async (request) => { const user = request.headers.get("x-user"); if (!user) throw new UnauthorizedError("Unauthenticated."); return context(user) },
    assertValidCsrf: (request) => { csrf.push(request.method); if (request.headers.get("x-csrf") === "bad") throw new ForbiddenError("csrf") },
    reportError: (error) => { reported.push(error) },
  })
  const send = async (handler: keyof typeof handlers, options: { body?: unknown; headers?: Record<string, string>; id?: string | undefined } = {}) => {
    const request = new Request("https://app.test/governance", { method: options.body === undefined ? "GET" : "POST", headers: { "x-user": "officer", ...(options.body === undefined ? {} : { "content-type": "application/json" }), ...options.headers }, ...(options.body === undefined ? {} : { body: typeof options.body === "string" ? options.body : JSON.stringify(options.body) }) })
    const response = await handlers[handler](request, { id: options.id ?? "none" })
    expect(response.headers.get("cache-control")).toBe("no-store")
    return { status: response.status, body: await response.json() as Record<string, never> }
  }
  return { backing, send, handlers, reported, csrf, fail: (error: Error) => { failing = error } }
}

const hold = { target: { kind: "tenant" }, reason: "case" }
const subject = { subjectType: "customer", subjectId: "c1", reason: "asked" }

describe("governance handlers", () => {
  it("places, lists, releases and requests, without the working progress", async () => {
    const t = setup()
    const placed = await t.send("placeHold", { body: hold })
    expect(placed).toMatchObject({ status: 201, body: { tenantId: "t1", placedBy: "officer" } })
    expect((await t.send("listHolds")).body).toMatchObject({ items: [{ id: placed.body.id }] })
    expect((await t.send("releaseHold", { id: placed.body.id, body: { reason: "done" } })).status).toBe(200)
    const exported = await t.send("requestExport", { body: subject })
    expect(exported.status).toBe(202)
    expect(exported.body).toMatchObject({ kind: "export", files: { parts: [] } })
    const erasure = await t.send("requestErasure", { body: subject })
    expect((await t.send("getRequest", { id: erasure.body.id })).body).toMatchObject({ report: { keyDestroyed: false, entities: {} } })
    for (const body of [exported.body, erasure.body]) for (const key of ["progress", "revision", "tenantId"]) expect(body).not.toHaveProperty(key)
    expect(t.reported).toEqual([])
  })

  it("checks the session, CSRF, the body and its size, and the full-export action", async () => {
    const t = setup((action) => action !== "governance.export.full")
    expect((await t.send("listHolds", { headers: { "x-user": "" } })).status).toBe(401)
    expect((await t.send("placeHold", { body: hold, headers: { "x-csrf": "bad" } })).status).toBe(403)
    expect(t.backing.rows("xonavaLegalHold")).toEqual([])
    for (const body of ["nope", { ...hold, tenantId: "t2" }, { reason: "r" }]) expect((await t.send("placeHold", { body })).status).toBe(400)
    expect((await t.send("placeHold", { body: "x".repeat(20_000) })).status).toBe(413)
    expect((await t.send("requestExport", { body: { ...subject, full: true } })).status).toBe(403)
    expect((await t.send("getRequest")).status).toBe(404)
  })

  it("reports an unexpected error and answers without its detail", async () => {
    const t = setup()
    t.fail(new Error("secret detail"))
    const answer = await t.send("listHolds")
    expect(answer.status).toBe(500)
    expect(JSON.stringify(answer.body)).not.toContain("secret detail")
    expect(t.reported).toHaveLength(1)
  })

  it("requires both hooks and documents typed routes", () => {
    expect(() => createGovernanceHandlers({ management: {} as never } as never)).toThrow(ConfigurationError)
    const document = generateOpenApiDocument({ resources: [], operations: Object.values(createGovernanceRouteContracts()).map((contract) => ({ contract })) } as never, { title: "t", version: "1", securitySchemes: { session: { type: "apiKey", in: "cookie", name: "s" } } }) as { paths: Record<string, unknown> }
    expect(Object.keys(document.paths).sort()).toEqual(["/governance/erasures", "/governance/exports", "/governance/holds", "/governance/holds/{id}/release", "/governance/requests/{id}"])
    expect(JSON.stringify(document)).toContain("manifestKey")
  })
})

describe("the typed client over the handlers", () => {
  it("places, lists, releases and requests through the route contracts", async () => {
    const t = setup()
    const client = createOperationClient(createGovernanceRouteContracts(), {
      baseUrl: "https://app.test",
      fetch: async (input, init) => {
        const request = new Request(input as string, init)
        request.headers.set("x-user", "officer")
        const [, , first, id] = new URL(request.url).pathname.split("/")
        const handlers = t.handlers
        if (first === "holds") return id === undefined ? (request.method === "GET" ? handlers.listHolds(request) : handlers.placeHold(request)) : handlers.releaseHold(request, { id })
        if (first === "requests") return handlers.getRequest(request, { id: id! })
        return first === "exports" ? handlers.requestExport(request) : handlers.requestErasure(request)
      },
    })
    const placed = await client.placeHold({ body: { target: { kind: "tenant" }, reason: "case" } })
    if (!placed.ok) throw new Error(placed.error.code)
    expect((await client.listHolds()).ok).toBe(true)
    expect((await client.releaseHold({ params: { id: placed.data.id }, body: { reason: "done" } })).ok).toBe(true)
    expect((await client.requestExport({ body: subject })).ok).toBe(true)
    const erasure = await client.requestErasure({ body: subject })
    if (!erasure.ok) throw new Error(erasure.error.code)
    const read = await client.getRequest({ params: { id: erasure.data.id } })
    if (!read.ok) throw new Error(read.error.code)
    expectTypeOf<Parameters<typeof client.placeHold>[0]>().not.toBeAny()
    expectTypeOf<Parameters<typeof client.placeHold>[0]["body"]["reason"]>().toEqualTypeOf<string>()
    expectTypeOf(read.data).not.toBeAny()
    expectTypeOf(read.data).not.toBeUnknown()
    expectTypeOf(read.data.kind).toEqualTypeOf<"export" | "erasure">()
  })
})

describe("governance handler views", () => {
  const stored = { id: "gr1", tenantId: "t1", revision: 3, subjectType: "customer", subjectId: "c1", state: "completed" }
  function answering(request: Record<string, unknown>) {
    const asked: unknown[] = []
    const handlers = createGovernanceHandlers({
      management: { getRequest: async () => request, requestExport: async (_: unknown, input: unknown) => { asked.push(input); return request } } as never,
      resolveContext: async () => context("officer"),
      assertValidCsrf: () => {},
    })
    return { handlers, asked }
  }
  const get = async (request: Record<string, unknown>) => (await answering(request).handlers.getRequest(new Request("https://app.test"), { id: "gr1" })).json() as Promise<Record<string, unknown>>
  const sent = { id: "gr1", subjectType: "customer", subjectId: "c1", state: "completed" }

  it("names the files of an export and nothing of its cursor", async () => {
    const parts = [{ key: "a/1", rows: 2, sha256: "h", internal: true }]
    expect(await get({ ...stored, kind: "export", progress: { step: 1, after: "o1", full: true, parts, manifestKey: "a/m" } })).toStrictEqual({ ...sent, kind: "export", files: { manifestKey: "a/m", parts: [{ key: "a/1", rows: 2, sha256: "h" }] } })
    expect(await get({ ...stored, kind: "export", progress: { parts: [] } })).toStrictEqual({ ...sent, kind: "export", files: { parts: [] } })
  })

  it("reports an erasure with its detail only when there is one", async () => {
    const report = { entities: { orders: { deleted: 1 } }, framework: { audit: 2 }, keyDestroyed: true, frameworkScrubbed: true, exportObjectsDeleted: 1 }
    expect(await get({ ...stored, kind: "erasure", progress: { step: 1, after: "o1", ...report, detail: "hold h1" } })).toStrictEqual({ ...sent, kind: "erasure", report: { ...report, detail: "hold h1" } })
    expect(await get({ ...stored, kind: "erasure", progress: { step: 1, ...report } })).toStrictEqual({ ...sent, kind: "erasure", report })
  })

  it("asks for a full export only when the body says true, and refuses a body that is null", async () => {
    const { handlers, asked } = answering({ ...stored, kind: "export", progress: { parts: [] } })
    const post = (body: string) => handlers.requestExport(new Request("https://app.test", { method: "POST", headers: { "content-type": "application/json" }, body }))
    for (const full of [undefined, false, true]) await post(JSON.stringify({ ...subject, ...(full === undefined ? {} : { full }) }))
    expect(asked.map((input) => (input as { full: boolean }).full)).toEqual([false, false, true])
    const refused = await post("null")
    expect(refused.status).toBe(400)
    expect(asked).toHaveLength(3)
  })

  it.each(["resolveContext", "assertValidCsrf"])("refuses to start without %s", (missing) => {
    const options = { management: {}, resolveContext: async () => context("officer"), assertValidCsrf: () => {}, [missing]: undefined }
    expect(() => createGovernanceHandlers(options as never)).toThrow(/require resolveContext and assertValidCsrf\. Fix/)
  })
})
