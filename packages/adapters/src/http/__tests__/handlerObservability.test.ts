import { beforeEach, describe, expect, it } from "vitest"
import { ForbiddenError, encodeExecutionScopeId, freezeRequestContext, type RequestContext } from "@xonava/core/domain"
import type { SpanHandle, TracingPort } from "@xonava/core/telemetry"
import { createApprovalService } from "@xonava/core/approval"
import { webhookRouteBindings, createWebhookHttpHandlers } from "../webhooks"
import { createGovernanceHandlers } from "../governance"
import { createMachineIdentityHandlers } from "../machineIdentity"
import { createApprovalHandlers } from "../approvalHandlers"
import type { HttpObservability } from "../httpTelemetry"
import { allowAllAbacBundle, allowAllModuleFacts, canonicalRequestNormalization, trustedSession } from "./canonicalRequest"
import { bulkApp } from "../../../../testing/integration/shared/bulk.js"
import { sqliteDriver } from "../../bulk/__tests__/sqliteDriver"

const INCOMING = "00-0af7651916cd43dd8448eb211c80319c-b7ad6b7169203331-01"
const scope = { kind: "tenant", tenantId: "t1" } as const

interface Span { readonly name: string; readonly attributes: Record<string, unknown>; status?: string; readonly errors: unknown[] }

function recording() {
  const spans: Span[] = []
  const metrics: [string, Record<string, string>][] = []
  const tracing: TracingPort = {
    startSpan(name, options): SpanHandle {
      const span: Span = { name, attributes: { ...options.attributes }, errors: [] }
      spans.push(span)
      return { setAttribute: (key, value) => { span.attributes[key] = value }, recordError: (failure) => { span.errors.push(failure) }, end: (status) => { span.status = status } }
    },
    inject: (carrier) => { carrier.traceparent = INCOMING },
    extract: (carrier) => (carrier.traceparent === undefined ? undefined : { traceparent: carrier.traceparent }),
  }
  const observe: HttpObservability = { tracing, metrics: { record: (metric, _value, labels) => { metrics.push([metric.name, { ...labels } as Record<string, string>]) } } }
  return { spans, metrics, observe }
}

/** What the handler's dependency does: answer, refuse the caller, or fail unexpectedly. */
type Outcome = "ok" | "refused" | "broken"
const behave = (outcome: Outcome) => {
  if (outcome === "refused") throw new ForbiddenError("sensitive-refusal")
  if (outcome === "broken") throw new Error("sensitive-error")
}

function context(): RequestContext {
  const actor = { id: "sensitive-actor", kind: "human", authentication: { kind: "authenticated", method: "test", authenticatedAt: "2026-09-10T00:00:00.000Z" } } as const
  const identity = { actor, subject: actor }
  const scopeId = encodeExecutionScopeId(scope)
  return freezeRequestContext({ requestId: "r", correlationId: "c", identity, scope, scopeId, authority: { identity, correlationId: "c", grant: { grantId: "g", source: { kind: "route", routeKey: "r" }, target: { scope, scopeId }, purpose: "p", reason: "t", issuedAt: "2026-09-10T00:00:00.000Z", policy: { policyKey: "p", policyVersion: 1, policyDigest: "d", evaluatedAt: "2026-09-10T00:00:00.000Z", authorizationModel: "snapshot" }, delegationChain: [], impersonation: { kind: "none" } } }, route: { routeKey: "r", operationKey: "r", definitionVersion: 1 }, signal: new AbortController().signal }, new Date("2026-09-10T00:00:00.000Z"))
}

const request = (method: string, body?: unknown, headers: Record<string, string> = {}) => new Request("https://host.test/sensitive-path?q=sensitive-query", {
  method, headers: { authorization: "Bearer sensitive-header", ...(body === undefined ? {} : { "content-type": "application/json" }), ...headers },
  ...(body === undefined ? {} : { body: JSON.stringify(body) }),
})

interface Row {
  readonly name: string
  readonly route: string
  readonly method: string
  readonly success: number
  readonly call: (observe: HttpObservability, outcome: Outcome) => Promise<Response>
}

const webhookHandlers = (observe: HttpObservability, run: (action: string, input: unknown, call: { traceContext?: unknown }) => Promise<unknown>, extra: object = {}) => {
  const base = canonicalRequestNormalization(trustedSession(scope))
  return createWebhookHttpHandlers({
    webhooks: { run } as never,
    normalization: { ...base, routeBindings: { ...base.routeBindings, ...webhookRouteBindings({ scopeResolution: { kind: "fixed", scope } }) } },
    adapterDeps: { assertValidCsrf: () => undefined, ...observe, ...extra },
  })
}

const rows: readonly Row[] = [
  {
    name: "webhooks", route: "webhooks.deliveries.replay", method: "POST", success: 200,
    call: (observe, outcome) => webhookHandlers(observe, async () => { behave(outcome); return {} })["deliveries.replay"](request("POST"), { id: "sensitive-id" }),
  },
  {
    name: "governance", route: "governance.listHolds", method: "GET", success: 200,
    call: (observe, outcome) => createGovernanceHandlers({
      ...observe, resolveContext: async () => context(), assertValidCsrf: () => undefined,
      management: { listHolds: async () => { behave(outcome); return [] } } as never,
    }).listHolds(request("GET")),
  },
  {
    name: "machine identity", route: "machineIdentity.listAccounts", method: "GET", success: 200,
    call: (observe, outcome) => createMachineIdentityHandlers({
      ...observe, resolveContext: async () => context(), assertValidCsrf: () => undefined,
      machineIdentity: { listAccounts: async () => { behave(outcome); return { items: [] } } } as never,
    }).listAccounts(new Request("https://host.test/accounts", { headers: { authorization: "Bearer sensitive-header" } })),
  },
  {
    name: "approvals", route: "approvals.list", method: "GET", success: 200,
    call: (observe, outcome) => {
      const base = canonicalRequestNormalization(trustedSession(scope, "sensitive-actor"))
      const binding = { ...base.routeBindings.list!, routeKey: "approvals.list", operationKey: "xonava.approvals.list" }
      const names = ["propose", "approve", "reject", "withdraw", "apply", "get", "list"]
      return createApprovalHandlers({
        service: { ...createApprovalService({ operations: [], authorize: () => true, resolveIdentity: () => null as never }), list: async () => { behave(outcome); return { items: [] } } } as never,
        adapterDeps: { ...observe, assertValidCsrf: () => undefined, resolveAbacBundle: async ({ moduleKey }) => allowAllAbacBundle(moduleKey), resolveModuleAuthorizationFacts: allowAllModuleFacts },
        requestNormalization: { ...base, routeBindings: Object.fromEntries(names.map((name) => [`approvals.${name}`, { ...binding, routeKey: `approvals.${name}` }])) },
        scope: { scope: "platform" }, skipCapabilityCheck: true,
        createPersistence: () => ({ dialect: "test", capabilities: {}, repository: () => { throw new Error("unused") } }) as never,
        runtimeCapabilities: { deferredExecution: false, cache: false },
        auditSinkFactory: () => ({ write: async () => {} }),
      }).list(new Request("https://host.test/approvals", { headers: { authorization: "Bearer sensitive-header" } }))
    },
  },
  {
    name: "bulk", route: "bulk.items.bulk.import", method: "POST", success: 201,
    call: (observe, outcome) => {
      const app = bulkApp(sqliteDriver)
      Object.assign(app.runtime.adapterDeps, observe)
      if (outcome !== "ok") app.objects.put = async () => { behave(outcome); throw new Error("unreachable") }
      return app.handlers.upload(new Request("https://bulk.test/uploads?format=csv", { method: "POST", headers: { "content-length": "30", authorization: "Bearer sensitive-header" }, body: "sku,name,qty,owner\na,one,1,amy" }))
    },
  },
]

const OUTCOMES = [
  { outcome: "ok", statusClass: "2xx", status: "ok" },
  { outcome: "refused", statusClass: "4xx", status: "ok" },
  { outcome: "broken", statusClass: "5xx", status: "error" },
] as const

describe("every framework handler set is observed", () => {
  beforeEach(async () => { await sqliteDriver.reset() })

  it.each(rows.flatMap((row) => OUTCOMES.map((expected) => ({ ...row, ...expected }))))("$name, $outcome: one request span and one duration under $route", async (row) => {
    const { spans, metrics, observe } = recording()
    const response = await row.call(observe, row.outcome)
    const code = row.outcome === "ok" ? row.success : row.outcome === "refused" ? 403 : 500
    expect(response.status, await response.clone().text()).toBe(code)
    const { route } = row
    const requests = spans.filter((span) => span.name === "xonava.http.request")
    expect(requests).toHaveLength(1)
    expect(requests[0]).toMatchObject({ status: row.status, attributes: { "xonava.http.method": row.method, "xonava.http.route": route, "xonava.http.status_code": code } })
    expect(metrics.filter(([name]) => name === "xonava.http.request.duration")).toEqual([["xonava.http.request.duration", { "xonava.http.route": route, "xonava.http.method": row.method, "xonava.http.status_class": row.statusClass }]])
    expect(JSON.stringify([spans, metrics])).not.toContain("sensitive")
  })

  // Request metadata is resolved outside these handlers' error handling, so a throwing resolver leaves the handler.
  it("records an error that leaves a handler as a 5xx and rethrows it", async () => {
    const { spans, metrics, observe } = recording()
    const handlers = webhookHandlers(observe, async () => ({}), { resolveHttpMetadata: () => { throw new Error("sensitive-error") } })
    await expect(handlers["endpoints.list"](request("GET"))).rejects.toThrow("sensitive-error")
    expect(spans[0]).toMatchObject({ status: "error", attributes: { "xonava.http.route": "webhooks.endpoints.list" } })
    expect(metrics).toEqual([["xonava.http.request.duration", { "xonava.http.route": "webhooks.endpoints.list", "xonava.http.method": "GET", "xonava.http.status_class": "5xx" }]])
    expect(JSON.stringify([spans, metrics])).not.toContain("sensitive")
  })
})

describe("jobs a handler enqueues continue the request's trace", () => {
  beforeEach(async () => { await sqliteDriver.reset() })

  it("hands a webhook action the trace for the delivery it queues, and nothing without a tracing port", async () => {
    let seen: { traceContext?: unknown } = {}
    const run = async (_action: string, _input: unknown, call: { traceContext?: unknown }) => { seen = call; return {} }
    await webhookHandlers(recording().observe, run)["endpoints.test"](request("POST"), { id: "e1" })
    expect(seen.traceContext).toEqual({ traceparent: INCOMING })
    await webhookHandlers({}, run)["endpoints.test"](request("POST"), { id: "e1" })
    expect("traceContext" in seen).toBe(false)
  })

  it.each([["with", true], ["without", false]] as const)("bulk upload, import and export jobs, %s a tracing port", async (_name, traced) => {
    const enqueued: { jobType: string; traceContext?: unknown }[] = []
    const store = sqliteDriver.jobs()
    const real = store.enqueue.bind(store)
    store.enqueue = (args) => { enqueued.push(args.job); return real(args) }
    const jobs = sqliteDriver.jobs.bind(sqliteDriver)
    sqliteDriver.jobs = () => store
    try {
      const observed = bulkApp(sqliteDriver)
      Object.assign(observed.runtime.adapterDeps, traced ? recording().observe : {})
      await observed.start(await observed.upload("sku,name,qty,owner\na,one,1,amy\n"))
      expect((await observed.handlers.exportStart(observed.post("/exports", { format: "csv" }, { "idempotency-key": "export-1" }))).status).toBe(202)
    } finally {
      sqliteDriver.jobs = jobs
    }
    // The cleanup of the upload, the import, the cleanup of the export, the export.
    expect(enqueued).toHaveLength(4)
    for (const job of enqueued) expect(job.traceContext).toEqual(traced ? { traceparent: INCOMING } : undefined)
  })
})
