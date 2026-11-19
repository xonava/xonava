import { describe, expect, it } from "vitest"
import { ConfigurationError } from "../../domain/errors"
import { FrameworkDefinitionRegistry } from "../../bootstrap/definitionRegistry"
import { compileFramework } from "../../bootstrap/compiler"
import { createVerifiedScopeResolution } from "../../security/scopeResolver"
import { createOperation, type OperationRunner } from "../createOperation"
import {
  INVARIANT_MANIFEST_VERSION,
  assertInvariantManifest,
  compileInvariantManifest,
  serializeInvariantManifest,
  type OperationInvariantManifest,
} from "../invariantManifest"

const allow = { authorize: async () => ({ allowed: true }) }

function operations(): OperationRunner<any, any>[] {
  const getOrder = createOperation<string, { id: string }>({
    key: "get-order",
    kind: "read",
    execute: async ({ input }) => ({ id: input }),
  })
  const listOrders = createOperation<void, { ids: string[] }>({
    key: "list-orders",
    kind: "read",
    atomicity: { kind: "standard", mode: "preferred" },
    execute: async () => ({ ids: [] }),
  })
  const createOrder = createOperation<{ sku: string }, { id: string }>({
    key: "create-order",
    kind: "mutation",
    securitySensitive: true,
    authorization: allow,
    atomicity: {
      kind: "standard",
      mode: "required",
      transactionOptions: { isolationLevel: "serializable", accessMode: "read write", timeoutMs: 5000 },
      retry: { maxAttempts: 3, on: ["serialization_failure", "deadlock"], backoff: { initialMs: 10, maxMs: 100, multiplier: 2, jitter: "none" } },
    },
    requiredRuntimeCapabilities: ["cache"],
    audit: { action: "order.create", resourceType: "order", required: true, auditGuarantee: "atomic", resolveResourceId: ({ result }) => result.id },
    outbox: { required: true },
    afterCommit: () => undefined,
    dataAccess: { kind: "declared", datasourceKey: "primary", resources: [{ kind: "entity", key: "orders", access: "write" }] },
    execute: async () => ({ id: "order-1" }),
  })
  const archiveOrder = createOperation<{ id: string }, { ok: boolean }>({
    key: "archive-order",
    kind: "mutation",
    authorization: allow,
    atomicity: { kind: "atomic-batch" },
    prepare: () => ({ commands: [], result: { ok: true } }),
  })
  return [getOrder, listOrders, createOrder, archiveOrder]
}

/** A plan with two routes (one mutation with a resolver scope, one read with a fixed scope) and two unbound operations. */
function fixture(options: { readonly runners?: readonly OperationRunner<any, any>[]; readonly sourceRevision?: string } = {}) {
  const registry = new FrameworkDefinitionRegistry()
  registry.register({ kind: "policy", key: "orders.write", definitionVersion: 1, config: { action: "write" } })
  registry.register({ kind: "scopeResolver", key: "host-tenant", definitionVersion: 1, allowedTargetKinds: ["tenant"] })
  registry.register({ kind: "operation", key: "get-order", definitionVersion: 1 })
  registry.register({ kind: "operation", key: "list-orders", definitionVersion: 1 })
  registry.register({ kind: "operation", key: "create-order", definitionVersion: 1, policyKey: "orders.write", requiredCapabilities: ["transactions"] })
  registry.register({ kind: "operation", key: "archive-order", definitionVersion: 1 })
  registry.register({ kind: "route", key: "create-order-route", definitionVersion: 1, method: "post", path: "/orders", operationKey: "create-order", exposure: "authenticated", scopeResolution: { kind: "resolver", resolverKey: "host-tenant", allowedTargetKinds: ["tenant"] }, authorizationPlanKey: "orders.write", mutation: { allowed: true, idempotencyRequirement: "required" } })
  registry.register({ kind: "route", key: "get-order-route", definitionVersion: 1, method: "get", path: "/orders/:id", operationKey: "get-order", exposure: "authenticated", scopeResolution: { kind: "fixed", scope: { kind: "application", applicationKey: "orders-app" } }, authorizationPlanKey: "orders.write", mutation: { allowed: false } })
  const resolver = { key: "host-tenant", resolve: async () => createVerifiedScopeResolution("host-tenant", { kind: "tenant", tenantId: "one" }) }
  const plan = compileFramework(registry, { frameworkVersion: "0.4.4", sourceRevision: options.sourceRevision ?? "test", availableCapabilities: ["transactions"], scopeResolvers: [resolver], compiledAt: "2026-11-19T00:00:00.000Z" })
  return { plan, runners: options.runners ?? operations() }
}

function compiled(): OperationInvariantManifest {
  const { plan, runners } = fixture()
  return compileInvariantManifest({ plan, operations: runners })
}

describe("compileInvariantManifest", () => {
  it("emits one entry per route entry point and one per unbound operation, in stable id order", () => {
    expect(compiled().entries.map(entry => entry.id)).toEqual([
      "operation:archive-order",
      "operation:list-orders",
      "route:create-order-route",
      "route:get-order-route",
    ])
    expect(compiled().manifestVersion).toBe(INVARIANT_MANIFEST_VERSION)
    expect(compiled().framework).toEqual({ frameworkVersion: "0.4.4" })
  })

  it("omits the source revision so the stored manifest does not drift on every commit", () => {
    const build = (sourceRevision: string) => {
      const { plan, runners } = fixture({ sourceRevision })
      return serializeInvariantManifest(compileInvariantManifest({ plan, operations: runners }))
    }
    expect(build("commit-aaaa")).toBe(build("commit-bbbb"))
    expect(build("commit-aaaa")).not.toContain("commit-aaaa")
  })

  it("describes a read route with a fixed scope and no mutation guarantees", () => {
    const entry = compiled().entries.find(e => e.id === "route:get-order-route")!
    expect(entry.entryPoint).toEqual({
      boundByRoute: true,
      routeKey: "get-order-route",
      method: "GET",
      pathTemplate: "/orders/:id",
      exposure: "authenticated",
      authorizationPolicyKey: "orders.write",
      scope: { kind: "fixed", scopeKind: "application" },
      idempotency: { applicable: false },
    })
    expect(entry.operation).toEqual({
      kind: "read",
      securitySensitive: false,
      policyKey: null,
      authorization: { kind: "none" },
      transaction: { atomicity: "none", transactionOptions: null, retry: null, execution: "none", atomicBatchFallback: false },
      occ: { declaredAtOperation: false, enforcedBy: "per-write-call" },
      audit: { enabled: false, action: null, resourceType: null, required: false, auditGuarantee: null, fallbackAuditGuarantee: null },
      effects: { outboxRequired: false, afterCommitHooks: 0, declaredRequiredGuarantees: [] },
      capabilities: { runtime: [], framework: [] },
      dataAccess: null,
    })
  })

  it("describes a transactional, audited, idempotent mutation with retry, outbox, hooks and data access", () => {
    const entry = compiled().entries.find(e => e.id === "route:create-order-route")!
    expect(entry.entryPoint).toEqual({
      boundByRoute: true,
      routeKey: "create-order-route",
      method: "POST",
      pathTemplate: "/orders",
      exposure: "authenticated",
      authorizationPolicyKey: "orders.write",
      scope: { kind: "resolver", resolverKey: "host-tenant", allowedTargetKinds: ["tenant"] },
      idempotency: { applicable: true, requirement: "required" },
    })
    expect(entry.operation).toEqual({
      kind: "mutation",
      securitySensitive: true,
      policyKey: "orders.write",
      authorization: { kind: "port" },
      transaction: {
        atomicity: "required",
        transactionOptions: { isolationLevel: "serializable", accessMode: "read write", timeoutMs: 5000 },
        retry: { maxAttempts: 3, on: ["deadlock", "serialization_failure"], backoff: { initialMs: 10, maxMs: 100, multiplier: 2, jitter: "none" } },
        execution: "none",
        atomicBatchFallback: false,
      },
      occ: { declaredAtOperation: false, enforcedBy: "per-write-call" },
      audit: { enabled: true, action: "order.create", resourceType: "order", required: true, auditGuarantee: "atomic", fallbackAuditGuarantee: null },
      effects: { outboxRequired: true, afterCommitHooks: 1, declaredRequiredGuarantees: [] },
      capabilities: { runtime: ["cache"], framework: ["transactions"] },
      dataAccess: { datasourceKey: "primary", resources: [{ kind: "entity", key: "orders", access: "write", source: null }] },
    })
  })

  it("describes unbound operations with explicit boundByRoute false, including preferred and atomic-batch atomicity", () => {
    const manifest = compiled()
    const list = manifest.entries.find(e => e.id === "operation:list-orders")!
    const archive = manifest.entries.find(e => e.id === "operation:archive-order")!
    expect(list.entryPoint).toEqual({ boundByRoute: false })
    expect(list.operation.transaction.atomicity).toBe("preferred")
    expect(archive.entryPoint).toEqual({ boundByRoute: false })
    expect(archive.operation.transaction).toMatchObject({ atomicity: "atomic-batch", retry: null, atomicBatchFallback: false })
    expect(archive.operation.authorization).toEqual({ kind: "port" })
  })

  it("records optimistic concurrency explicitly on every operation rather than as none", () => {
    for (const entry of compiled().entries) {
      expect(entry.operation.occ).toEqual({ declaredAtOperation: false, enforcedBy: "per-write-call" })
    }
  })

  it("is deterministic: the same input yields byte-identical JSON across compilations", () => {
    const first = serializeInvariantManifest(compiled())
    const second = serializeInvariantManifest(compiled())
    expect(second).toBe(first)
    const reordered = fixture({ runners: [...operations()].reverse() })
    expect(serializeInvariantManifest(compileInvariantManifest({ plan: reordered.plan, operations: reordered.runners }))).toBe(first)
  })

  it("returns a deep-frozen manifest", () => {
    const manifest = compiled()
    expect(Object.isFrozen(manifest)).toBe(true)
    expect(Object.isFrozen(manifest.entries)).toBe(true)
    expect(Object.isFrozen(manifest.entries[0]!.operation)).toBe(true)
    expect(Object.isFrozen(manifest.entries[0]!.operation.transaction)).toBe(true)
    const create = manifest.entries.find(e => e.id === "route:create-order-route")!
    expect(Object.isFrozen(create.operation.transaction.retry!.on)).toBe(true)
    expect(Object.isFrozen(create.operation.dataAccess!.resources[0])).toBe(true)
  })

  it("serializes with sorted keys so snapshots and diffs are stable", () => {
    const text = serializeInvariantManifest(compiled())
    const parsed = JSON.parse(text) as Record<string, unknown>
    expect(Object.keys(parsed)).toEqual(["entries", "framework", "manifestVersion"])
    expect(JSON.parse(text)).toEqual(JSON.parse(serializeInvariantManifest(JSON.parse(text) as OperationInvariantManifest)))
  })

  it("fails closed when a route's operation has no runner", () => {
    const { plan, runners } = fixture({ runners: operations().filter(runner => runner.key !== "create-order") })
    expect(() => compileInvariantManifest({ plan, operations: runners })).toThrow(ConfigurationError)
    // Every route operation is also a compiled operation, so the compiled-operation check reports this first.
    expect(() => compileInvariantManifest({ plan, operations: runners })).toThrow(/no operation runner for/)
  })

  it("fails closed when two runners share a key", () => {
    const [get, ...rest] = operations()
    const { plan } = fixture()
    expect(() => compileInvariantManifest({ plan, operations: [get!, get!, ...rest] })).toThrow(/duplicate operation runner/)
  })

  it("fails closed when a runner's key is absent from the compiled plan", () => {
    const { plan, runners } = fixture()
    const ghost = createOperation<void, void>({ key: "ghost-op", kind: "read", execute: async () => undefined })
    expect(() => compileInvariantManifest({ plan, operations: [...runners, ghost] })).toThrow(/is not in the compiled plan/)
  })

  it("fails closed when a compiled operation has no runner to describe its guarantees", () => {
    const { plan, runners } = fixture({ runners: operations().filter(runner => runner.key !== "list-orders") })
    expect(() => compileInvariantManifest({ plan, operations: runners })).toThrow(/no operation runner for compiled operation/)
  })
})

describe("assertInvariantManifest", () => {
  it("passes against the stored manifest it was compiled into", () => {
    const actual = compiled()
    expect(() => assertInvariantManifest(actual, JSON.parse(serializeInvariantManifest(actual)))).not.toThrow()
  })

  function expectDrift(mutate: (expected: any) => void, pattern: RegExp): void {
    const actual = compiled()
    const expected = JSON.parse(serializeInvariantManifest(actual))
    mutate(expected)
    expect(() => assertInvariantManifest(actual, expected)).toThrow(ConfigurationError)
    expect(() => assertInvariantManifest(actual, expected)).toThrow(pattern)
  }
  const create = (expected: any) => expected.entries.find((e: any) => e.id === "route:create-order-route")

  it("detects a transaction drift, naming the entry and field", () => {
    expectDrift(e => { create(e).operation.transaction.retry.maxAttempts = 9 }, /route:create-order-route\.operation\.transaction\.retry/)
  })
  it("detects an authorization policy drift on the entry point", () => {
    expectDrift(e => { create(e).entryPoint.authorizationPolicyKey = "orders.other" }, /route:create-order-route\.entryPoint\.authorizationPolicyKey/)
  })
  it("detects an idempotency drift", () => {
    expectDrift(e => { create(e).entryPoint.idempotency.requirement = "optional" }, /route:create-order-route\.entryPoint\.idempotency/)
  })
  it("detects an audit drift", () => {
    expectDrift(e => { create(e).operation.audit.auditGuarantee = "durable" }, /route:create-order-route\.operation\.audit\.auditGuarantee/)
  })
  it("detects an effects drift", () => {
    expectDrift(e => { create(e).operation.effects.outboxRequired = false }, /route:create-order-route\.operation\.effects\.outboxRequired/)
  })
  it("detects a capability drift", () => {
    expectDrift(e => { create(e).operation.capabilities.runtime = [] }, /route:create-order-route\.operation\.capabilities\.runtime/)
  })
  it("detects a data access drift", () => {
    expectDrift(e => { create(e).operation.dataAccess.datasourceKey = "replica" }, /route:create-order-route\.operation\.dataAccess\.datasourceKey/)
  })
  it("detects an OCC drift", () => {
    expectDrift(e => { create(e).operation.occ.enforcedBy = "none-declared" }, /route:create-order-route\.operation\.occ\.enforcedBy/)
  })
  it("detects a tenant scope drift", () => {
    expectDrift(e => { create(e).entryPoint.scope.allowedTargetKinds = ["platform"] }, /route:create-order-route\.entryPoint\.scope\.allowedTargetKinds/)
  })
  it("detects an unbound operation's drift", () => {
    expectDrift(e => { e.entries.find((x: any) => x.id === "operation:archive-order").operation.transaction.atomicity = "required" }, /operation:archive-order\.operation\.transaction\.atomicity/)
  })
  it("detects an operation entry added or removed", () => {
    expectDrift(e => { e.entries = e.entries.filter((x: any) => x.id !== "operation:list-orders") }, /operation:list-orders: entry added/)
    expectDrift(e => { e.entries.push({ ...e.entries[0], id: "operation:extra" }) }, /operation:extra: entry removed/)
  })
  it("detects a framework version drift", () => {
    expectDrift(e => { e.framework.frameworkVersion = "0.4.5" }, /framework\.frameworkVersion/)
  })

  it("fails closed on an unsupported expected manifest version", () => {
    const actual = compiled()
    expect(() => assertInvariantManifest(actual, { ...JSON.parse(serializeInvariantManifest(actual)), manifestVersion: 2 })).toThrow(/version is unsupported/)
  })

  it("fails closed on a structurally malformed expected manifest", () => {
    const actual = compiled()
    expect(() => assertInvariantManifest(actual, { manifestVersion: 1 })).toThrow(/malformed/)
    expect(() => assertInvariantManifest(actual, "not a manifest")).toThrow(/malformed/)
    expect(() => assertInvariantManifest(actual, null)).toThrow(/malformed/)
  })

  function expectMalformed(expected: unknown): void {
    const actual = compiled()
    expect(() => assertInvariantManifest(actual, expected)).toThrow(ConfigurationError)
    expect(() => assertInvariantManifest(actual, expected)).toThrow(/expected invariant manifest is malformed/)
  }
  const parsed = () => JSON.parse(serializeInvariantManifest(compiled())) as any

  it("fails closed when an expected entry is not a plain object", () => {
    for (const entry of [null, "route:create-order-route", ["route:create-order-route"], 7]) {
      const expected = parsed()
      expected.entries[0] = entry
      expectMalformed(expected)
    }
  })

  it("fails closed when an expected entry has no string id", () => {
    const missing = parsed()
    delete missing.entries[0].id
    expectMalformed(missing)
    const numeric = parsed()
    numeric.entries[0].id = 42
    expectMalformed(numeric)
  })

  it("fails closed when two expected entries share an id instead of silently keeping one", () => {
    const expected = parsed()
    expected.entries.push({ ...expected.entries[0] })
    expectMalformed(expected)
  })

  it("fails closed when expected contains a value canonical JSON rejects", () => {
    const withFunction = parsed()
    withFunction.entries[0].operation.transaction.extra = () => 1
    expectMalformed(withFunction)
    const withNaN = parsed()
    withNaN.entries[0].operation.transaction.retry = NaN
    expectMalformed(withNaN)
    const withUndefinedInArray = parsed()
    withUndefinedInArray.entries[0].operation.transaction.retry = { on: [undefined] }
    expectMalformed(withUndefinedInArray)
  })

  it("fails closed when expected has no framework object", () => {
    const expected = parsed()
    delete expected.framework
    expectMalformed(expected)
  })

  it("keeps drift errors detail-free: no expected or actual values appear in the message", () => {
    const actual = compiled()
    const expected = JSON.parse(serializeInvariantManifest(actual))
    create(expected).entryPoint.authorizationPolicyKey = "PRIVATE-EXPECTED-VALUE-123"
    create(expected).operation.audit.action = "PRIVATE-AUDIT-ACTION-456"
    let message = ""
    try { assertInvariantManifest(actual, expected) } catch (error) { message = (error as Error).message }
    expect(message).toMatch(/invariant manifest drift/)
    expect(message).not.toContain("PRIVATE-EXPECTED-VALUE-123")
    expect(message).not.toContain("PRIVATE-AUDIT-ACTION-456")
    expect(message).not.toContain("orders.write")
    expect(message).not.toContain("order.create")
  })
})
