import { unrelatedKeySession } from "./restrictedKey"
import { createApprovalService } from "@xonava/core/approval"
import { defineEntity } from "@xonava/core/entity"
import type { IdempotencyPort } from "@xonava/core/events"
import { createOperation } from "@xonava/core/operation"
import { type VersionedEntityDescriptor } from "@xonava/core/persistence"
import { createUnrestrictedMutationPlan, createVerifiedScopeResolution } from "@xonava/core/security"
import { bindAbacSecurityDigest, ConfigurationError, ConflictError, ForbiddenError, encodeExecutionScopeId, freezeRequestContext } from "@xonava/core/domain"
import { describe, expect, it, vi } from "vitest"
import { createInMemoryApprovalProvider } from "../../../../testing/src/in-memory-approvals"
import { generateOpenApiDocument } from "../../openapi"
import { createApprovalRouteContracts } from "../../openapi/approvalRoutes"
import type { FrameworkAdapterDeps } from "../../server"
import { createApprovalHandlers, type ApprovalHandlerOptions } from "../approvalHandlers"
import type { SerializedResponseIdempotencyPort } from "../idempotency"
import { allowAllModuleFacts, canonicalRequestNormalization, trustedSession } from "./canonicalRequest"

interface Order { id: string; tenantId: string; amount: number; version: number }
const ORDER: VersionedEntityDescriptor<Order> = { name: "orders", primaryKey: "id", tenantField: "tenantId", versionField: "version", fields: { id: { type: "string" }, tenantId: { type: "string" }, amount: { type: "integer" }, version: { type: "integer" } } }
type Input = { amount: number }
const METHODS = ["propose", "approve", "reject", "withdraw", "apply", "get", "list"] as const

const bundle = (moduleKey: string, updates: readonly string[] = ["update"]) => bindAbacSecurityDigest({
  mode: "platform", moduleKey, context: {}, defaultEffect: "deny", fieldCatalog: {},
  policies: [{
    source: { policyId: "allow", scopeType: "platform_default" }, moduleKey, effect: "allow", priority: 1,
    payload: { actions: [...METHODS, "read", "manage", ...updates], capabilities: ["manage"], conditions: { version: 2, systemScope: { logic: "AND", conditions: [] }, userFilters: { logic: "AND", conditions: [] } } },
    compiledConditions: { kind: "literal", value: true },
  }],
} as never)

/** A replay cache over one map, enough to show which requests share a receipt. Like the real stores, it commits a reservation once. */
function idempotencyPort(): SerializedResponseIdempotencyPort & { markCommittedInTransaction: (...args: never[]) => Promise<void> } {
  const rows = new Map<string, { fingerprint: string; result?: unknown; committed?: boolean }>()
  return {
    acquire: async ({ scope, key, fingerprint }: { scope: string; key: string; fingerprint: string }) => {
      const row = rows.get(`${scope} ${key}`)
      if (!row) {
        rows.set(`${scope} ${key}`, { fingerprint })
        return { outcome: "acquired", token: "token" }
      }
      return row.fingerprint !== fingerprint ? { outcome: "conflict" } : { outcome: "replay", result: row.result }
    },
    renew: async () => undefined,
    markCommittedInTransaction: async ({ scope, key }: { scope: string; key: string }) => {
      const row = rows.get(`${scope} ${key}`)!
      if (row.committed === true) throw new ConflictError("the reservation is already committed")
      row.committed = true
    },
    complete: async ({ scope, key, result }: { scope: string; key: string; result: unknown }) => { rows.get(`${scope} ${key}`)!.result = result },
    abandon: async ({ scope, key }: { scope: string; key: string }) => { rows.delete(`${scope} ${key}`) },
  } as never
}

function setup(overrides: Partial<ApprovalHandlerOptions> = {}, keyed?: ReturnType<typeof trustedSession>) {
  /** What `resolveIdentity` says about attribute policies: the proposer's denies, allows, or there are none. */
  const policies = { proposer: "allow" as "allow" | "deny" | "none" }
  const memory = createInMemoryApprovalProvider()
  const operation = createOperation<Input, number>({
    key: "orders.amount", kind: "mutation", idempotency: { mode: "required" }, atomicity: { kind: "standard", mode: "required" },
    authorization: { authorize: async ({ operation }) => ({ allowed: true, plan: createUnrestrictedMutationPlan({ identity: operation.request!.identity, scope: operation.request!.scope, writableFields: new Set(["amount"]) }) }) },
    approval: {
      requiredApprovals: 1, expiresInMs: 60_000, definitionVersion: 1,
      input: { parse: (value: unknown) => value as Input, parseAsync: async (value: unknown) => value as Input },
      capture: async ({ operation }) => ({ resourceType: "order", resourceId: "o-1", version: (await operation.persistence.repository<Order, string>(ORDER).findById("o-1"))!.version }),
    },
    execute: async ({ operation, input }) => {
      operation.enforceAbac?.enforce("update", { id: "o-1" })
      await operation.persistence.repository<Order, string>(ORDER).update("o-1", { amount: input.amount }, { optimisticConcurrency: { expectedVersion: 1 } })
      return 4242
    },
  }).definition
  const port = idempotencyPort()
  let actor = { id: "alice", tenantId: "t1" }
  const session = () => keyed ?? trustedSession({ kind: "tenant", tenantId: actor.tenantId }, actor.id)
  const base = canonicalRequestNormalization(session)
  const requestNormalization = {
    ...base,
    routeBindings: Object.fromEntries(METHODS.map((name) => [`approvals.${name}`, {
      ...base.routeBindings[name === "get" || name === "list" ? "list" : "create"], routeKey: `approvals.${name}`, operationKey: `xonava.approvals.${name}`,
      scopeResolution: { kind: "resolver", resolverKey: "tenant", allowedTargetKinds: ["tenant"] },
    }])),
    resolverBindings: new Map([["tenant", { key: "tenant", allowedTargetKinds: ["tenant"], resolver: { key: "tenant", resolve: async () => createVerifiedScopeResolution("tenant", { kind: "tenant", tenantId: actor.tenantId }) } }]]),
  } as never
  const service = createApprovalService({
    operations: [operation], authorize: () => true,
    resolveIdentity: ({ identity, tenantId }) => {
      const scope = { kind: "tenant", tenantId } as const
      const scopeId = encodeExecutionScopeId(scope)
      const now = "2026-09-10T00:00:00.000Z"
      const enforceAbac = policies.proposer === "none" ? null : { enforce: () => { if (policies.proposer === "deny" && identity.actor.id === "alice") throw new ForbiddenError("The proposer's policy denies the change.") } }
      const request = freezeRequestContext({
        requestId: "r-1", correlationId: "c-1", identity, scope, scopeId,
        authority: { identity, correlationId: "c-1", grant: { grantId: "g-1", source: { kind: "route", routeKey: "x" }, target: { scope, scopeId }, purpose: "test", reason: "test", issuedAt: now, policy: { policyKey: "test", policyVersion: 1, policyDigest: "test", evaluatedAt: now, authorizationModel: "snapshot" }, delegationChain: [], impersonation: { kind: "none" } } },
        route: { routeKey: "x", operationKey: "orders.amount", definitionVersion: 1 }, signal: new AbortController().signal,
      }, new Date(now))
      return { request, enforceAbac }
    },
  })
  const deps: FrameworkAdapterDeps = { assertValidCsrf: vi.fn(), resolveAbacBundle: vi.fn(async ({ moduleKey }) => bundle(moduleKey)), resolveModuleAuthorizationFacts: allowAllModuleFacts, createIdempotencyPort: <T>() => port as unknown as IdempotencyPort<T> }
  const options: ApprovalHandlerOptions = {
    service, adapterDeps: deps, requestNormalization, scope: { scope: "tenant" }, skipCapabilityCheck: true,
    createPersistence: () => memory.persistence, runtimeCapabilities: { deferredExecution: false, cache: false },
    auditSinkFactory: (_context, persistence) => memory.auditSinkFactory.create(persistence!), ...overrides,
  }
  const handlers = createApprovalHandlers(options)
  let keys = 0
  async function call(name: (typeof METHODS)[number], args: { as?: string; tenantId?: string; id?: string; body?: unknown; key?: string; query?: string } = {}) {
    actor = { id: args.as ?? "alice", tenantId: args.tenantId ?? "t1" }
    const read = name === "get" || name === "list"
    const response = await handlers[name](new Request(`https://example.test/approvals${args.query ?? ""}`, {
      method: read ? "GET" : "POST",
      ...(read ? {} : { headers: { "idempotency-key": args.key ?? `key-${++keys}`, ...(args.body === undefined ? {} : { "content-type": "application/json" }) } }),
      ...(args.body === undefined ? {} : { body: JSON.stringify(args.body) }),
    }), args.id === undefined ? undefined : { params: Promise.resolve({ id: args.id }) })
    const body = await response.json() as Record<string, any>
    return { status: response.status, body }
  }
  const seed = () => memory.persistence.repository<Order, string>(ORDER).insert({ id: "o-1", tenantId: "t1", amount: 1, version: 1 })
  return { call, seed, memory, deps, policies }
}

describe("approval HTTP handlers", () => {
  it("propose, approve and apply a change, answering with the proposal and never the operation's result", async () => {
    const t = setup()
    await t.seed()
    const contracts = createApprovalRouteContracts()
    const matches = (name: keyof typeof contracts, body: object) => expect(Object.keys(body).sort()).toEqual(Object.keys((contracts[name].output.node as { properties: object }).properties).sort())
    const proposed = await t.call("propose", { body: { operationKey: "orders.amount", input: { amount: 7 } } })
    expect(proposed.status).toBe(201)
    matches("propose", proposed.body)
    const { id, inputDigest } = proposed.body as { id: string; inputDigest: string }
    const approval = await t.call("approve", { as: "bob", id, body: { inputDigest, reason: "checked" }, key: "approve-1" })
    expect(approval).toMatchObject({ status: 200, body: { status: "approved" } })
    matches("approve", approval.body)
    expect(await t.call("approve", { as: "bob", id, body: { inputDigest, reason: "checked" }, key: "approve-1" })).toEqual(approval)
    const applied = await t.call("apply", { as: "carol", id, body: { inputDigest } })
    expect(applied).toMatchObject({ status: 200, body: { status: "applied" } })
    matches("apply", applied.body)
    expect(JSON.stringify(applied.body)).not.toContain("4242")
    expect(t.memory.rows("orders")[0]).toMatchObject({ amount: 7 })
    const got = await t.call("get", { as: "bob", id })
    matches("get", got.body)
    expect(got.body).toMatchObject({ input: { amount: 7 }, decisions: [{ approverId: "bob", reason: "checked" }] })
    const listed = await t.call("list", { as: "bob", query: "?status=applied&page=1&pageSize=10" })
    matches("list", listed.body)
    expect(listed.body.rows).toHaveLength(1)
    expect((await t.call("list", { as: "bob", query: "?pageSize=101" })).status).toBe(400)
    expect((await t.call("list", { as: "bob", query: "?extra=1" })).status).toBe(400)
  })

  it("an applied change retires its entity's cache and then tells live clients; no other step does", async () => {
    const steps: unknown[] = []
    const order = defineEntity({ moduleKey: "sales", entity: { ...ORDER, fields: { ...ORDER.fields, version: { type: "number" } } } as never, entityScope: { kind: "tenant" }, policy: { skipCapabilityCheck: true }, audit: false, cache: { tag: "orders-tag" }, routes: { create: false, update: false, delete: false } })
    const cache = { capabilities: { tagGenerationConsistency: "linearizable", coherenceScope: "shared" }, getTagGeneration: async () => "0", advanceTagGeneration: async (tag: string) => { steps.push(tag); return "1" } }
    const run = async (entities: Record<string, typeof order>) => {
      steps.length = 0
      const t = setup({ live: { bus: { publish: async (scopeId, messages) => { steps.push([scopeId, messages.map(({ topic }) => topic)]) }, subscribe: async () => async () => undefined } }, liveEntities: entities, getCacheAdapter: async () => cache as never })
      await t.seed()
      const { id, inputDigest } = (await t.call("propose", { body: { operationKey: "orders.amount", input: { amount: 7 } } })).body as { id: string; inputDigest: string }
      await t.call("approve", { as: "bob", id, body: { inputDigest } }); expect(steps).toEqual([])
      expect((await t.call("apply", { as: "carol", id, body: { inputDigest } })).status).toBe(200)
    }
    await run({ order })
    expect(steps.at(-1)).toEqual([encodeExecutionScopeId({ kind: "tenant", tenantId: "t1" }), ["entity.list?entity=sales%3Aorders", "entity.record?entity=sales%3Aorders&id=o-1"]])
    expect(steps.slice(0, -1).length).toBeGreaterThan(0); expect(JSON.stringify(steps.slice(0, -1))).toContain("orders-tag")
    // A target that is not named.
    await run({ invoice: order }); expect(steps).toEqual([])
    const bus = { publish: async () => undefined, subscribe: async () => async () => undefined }
    expect(() => setup({ liveEntities: { order }, live: { bus } })).toThrow(ConfigurationError); expect(() => setup({ liveEntities: { order }, getCacheAdapter: async () => cache as never })).toThrow(ConfigurationError)
  })

  it("applies under the proposer's policies, not the applying caller's", async () => {
    const t = setup()
    await t.seed()
    const approved = async () => {
      const { id, inputDigest } = (await t.call("propose", { body: { operationKey: "orders.amount", input: { amount: 7 } } })).body as { id: string; inputDigest: string }
      await t.call("approve", { as: "bob", id, body: { inputDigest } })
      return { as: "carol", id, body: { inputDigest } }
    }
    const held = await approved()
    // The applier's module policies allow the update; the proposer's deny it.
    t.policies.proposer = "deny"
    expect((await t.call("apply", held)).status).toBe(403)
    // No policies for the proposer, while the caller is held to some: a misconfiguration, never an unchecked run.
    t.policies.proposer = "none"
    expect((await t.call("apply", held)).status).toBe(500)
    expect(t.memory.rows("orders")[0]).toMatchObject({ amount: 1 })
    // The applier's module policies do not allow the update; the proposer's do.
    t.policies.proposer = "allow"
    vi.mocked(t.deps.resolveAbacBundle).mockImplementation(async ({ moduleKey }) => bundle(moduleKey, []))
    expect(await t.call("apply", held)).toMatchObject({ status: 200, body: { status: "applied" } })
    expect(t.memory.rows("orders")[0]).toMatchObject({ amount: 7 })
  })

  it("rejects, withdraws, and answers another tenant's proposal as a missing one", async () => {
    const t = setup()
    await t.seed()
    const propose = async () => (await t.call("propose", { body: { operationKey: "orders.amount", input: { amount: 7 } } })).body as { id: string; inputDigest: string }
    const first = await propose()
    const second = await propose()
    const foreign = { tenantId: "t2", as: "mallory" }
    for (const [name, body] of [["get", undefined], ["approve", { inputDigest: first.inputDigest }], ["reject", { inputDigest: first.inputDigest }], ["withdraw", undefined], ["apply", { inputDigest: first.inputDigest }]] as const) {
      const theirs = await t.call(name, { ...foreign, id: first.id, body })
      const missing = await t.call(name, { ...foreign, id: "absent", body })
      expect(theirs.status).toBe(404)
      expect(theirs.body.error ?? theirs.body.code).toEqual(missing.body.error ?? missing.body.code)
    }
    expect((await t.call("list", foreign)).body.rows).toEqual([])
    expect(await t.call("reject", { as: "bob", id: first.id, body: { inputDigest: first.inputDigest } })).toMatchObject({ status: 200, body: { status: "rejected" } })
    expect(await t.call("withdraw", { id: second.id })).toMatchObject({ status: 200, body: { status: "withdrawn" } })
    // One key cannot stand for two proposals.
    const [a, b] = [await propose(), await propose()]
    expect((await t.call("withdraw", { id: a.id, key: "same" })).status).toBe(200)
    expect((await t.call("withdraw", { id: b.id, key: "same" })).status).toBe(409)
  })

  it("needs a key, a CSRF token, a session with the module action and a known body", async () => {
    const t = setup()
    await t.seed()
    expect((await t.call("propose", { body: { operationKey: "orders.amount", input: {}, extra: 1 } })).status).toBe(400)
    expect((await t.call("approve", { id: "x", body: {} })).status).toBe(400)
    vi.mocked(t.deps.assertValidCsrf).mockImplementationOnce(() => { throw new Error("csrf") })
    expect((await t.call("withdraw", { id: "x" })).status).toBe(500)
    vi.mocked(t.deps.resolveAbacBundle).mockResolvedValue(null as never)
    expect((await t.call("list")).status).toBe(403)
    expect((await t.call("withdraw", { id: "x" })).status).toBe(403)
  })

  it("is refused without a capability declaration, an audit sink or a route binding", () => {
    expect(() => setup({ skipCapabilityCheck: undefined as never })).toThrow("customCapabilityKey")
    expect(() => setup({ customCapabilityKey: "approvals" })).toThrow("customCapabilityKey")
    expect(() => setup({ auditSinkFactory: undefined as never })).toThrow("auditSinkFactory")
    expect(() => setup({ moduleKey: "other" })).toThrow("route binding")
  })

  it("is described by the OpenAPI document", () => {
    const document = generateOpenApiDocument({ resources: [], operations: Object.values(createApprovalRouteContracts()) }, { title: "t", version: "1", securitySchemes: { session: { type: "apiKey", in: "cookie", name: "s" } } })
    expect(Object.keys(document.paths as object).sort()).toEqual(["/approvals", "/approvals/{id}", "/approvals/{id}/apply", "/approvals/{id}/approve", "/approvals/{id}/reject", "/approvals/{id}/withdraw"])
  })

  it("pins every route contract, and follows a chosen base path and module", () => {
    const operations = Object.values(createApprovalRouteContracts({ basePath: "/a", moduleKey: "held" }))
    expect(operations.map((contract) => contract.routeKey)).toEqual(METHODS.map((name) => `held.${name}`))
    const document = generateOpenApiDocument({ resources: [], operations }, { title: "t", version: "1", securitySchemes: { session: { type: "apiKey", in: "cookie", name: "s" } } })
    expect(document.paths).toMatchSnapshot()
  })

  it("refuses bad identifiers, queries and bodies before the service", async () => {
    const t = setup()
    await t.seed()
    const long = "x".repeat(101)
    for (const [name, args] of [
      ["get", { id: long }], ["get", { id: "" }], ["withdraw", { id: long }], ["approve", { id: "a", body: { inputDigest: long } }],
      ["reject", { id: "a", body: { inputDigest: "d", reason: "r".repeat(1001) } }], ["apply", { id: "a", body: { inputDigest: "" } }],
      ["apply", { id: "a", body: { inputDigest: "d", extra: 1 } }], ["propose", { body: { operationKey: "", input: {} } }], ["propose", { body: { operationKey: "x".repeat(256), input: {} } }],
      ["list", { query: "?status=open" }], ["list", { query: "?page=0" }], ["list", { query: "?pageSize=0" }], ["list", { query: `?resourceType=${"r".repeat(129)}` }], ["list", { query: `?resourceId=${"r".repeat(256)}` }],
    ] as const) expect([name, (await t.call(name, args)).status]).toEqual([name, 400])
    expect((await t.call("list", { query: "?resourceType=order&resourceId=o-1&page=2&pageSize=100" })).body).toMatchObject({ rows: [], page: 2, pageSize: 100 })
    expect(t.memory.rows("approvals")).toEqual([])
  })
})

describe("approval management with an API key of unrelated scopes", () => {
  it("refuses every route, reads included, although the authorizer allows", async () => {
    const t = setup({}, await unrelatedKeySession({ kind: "tenant", tenantId: "t1" }))
    const inputDigest = "d".repeat(64)
    const bodies = { propose: { operationKey: "orders.amount", input: { amount: 7 } }, approve: { inputDigest }, reject: { inputDigest }, withdraw: undefined, apply: { inputDigest }, get: undefined, list: undefined }
    for (const name of METHODS) {
      const response = await t.call(name, { id: "a-1", body: bodies[name] })
      expect([name, response.status, response.body.code]).toEqual([name, 403, "CAPABILITY_REQUIRED"])
    }
  })
})
