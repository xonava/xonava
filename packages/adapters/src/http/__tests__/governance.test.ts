import { describe, expect, it } from "vitest"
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
  return { backing, send, reported, csrf, fail: (error: Error) => { failing = error } }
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
