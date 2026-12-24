import { describe, expect, it, vi } from "vitest"
import { dispatchDueJobs } from "../../execution/dispatcher"
import { createJobRegistry } from "../../execution/jobRegistry"
import { encodeEnqueueAuthority, type StoredJob } from "../../execution/types"
import { definition, storedJob } from "../../execution/__tests__/executionMutationHarness"
import { testAuthority, testProvenance } from "../../execution/__tests__/authorityFixtures"
import { dispatchWorkflows } from "../../workflow/workflowDispatcher"
import { encodeStartAuthority } from "../../workflow/store"
import {
  DurableExecutionAuthorityError,
  MAX_DURABLE_EXECUTION_AUTHORITY_BYTES,
  createDurableExecutionAuthority,
  createFactBackedAuthorityRevalidator,
  decodeDurableExecutionAuthority,
  decodeStoredExecutionAuthority,
  deriveDurableExecutionAuthority,
  encodeDurableExecutionAuthority,
  executionAuthorityBasisFromPlan,
  isDurableExecutionAuthority,
  resolveRunAuthority,
  validateDurableExecutionAuthority,
  type DurableExecutionAuthorityV1,
  type ExecutionAuthorityRevalidator,
  revalidateStoredExecutionAuthority,
} from "../durableExecutionAuthority"
import { replayInboxRecord } from "../../events/durability/delivery"
import type { InboxRecord } from "../../events/durability/inbox"
import { createUnrestrictedMutationPlan } from "../authorizedExecutionPlan"
import { asReserved, reserveStartFixture } from "../../execution/__tests__/jobStoreStartFixture"
import { createMutationOperationContext, createOperationContext, createOperationRunContext } from "../../operation/operationContext"
import { assertIssuedApiKeyIdentity, freezeRequestContext, encodeExecutionScopeId, type RequestContext } from "../../domain"

const TENANT_A = { kind: "tenant", tenantId: "a" } as const
const TENANT_B = { kind: "tenant", tenantId: "b" } as const
const SYSTEM = { kind: "system", systemKey: "framework" } as const
const NOW = new Date("2026-03-10T12:00:00.000Z")

const mutable = (value: DurableExecutionAuthorityV1): Record<string, unknown> => JSON.parse(JSON.stringify(value)) as Record<string, unknown>

describe("durable execution authority format", () => {
  it("round-trips through the canonical encoder and decoder", () => {
    const authority = testAuthority(TENANT_A, { basis: { kind: "system", reason: "nightly" }, revalidation: { kind: "revalidate-on-run", method: "identity-active" } })
    const decoded = decodeDurableExecutionAuthority(encodeDurableExecutionAuthority(authority))
    expect(decoded).toEqual(authority)
    expect(Object.isFrozen(decoded)).toBe(true)
    expect(isDurableExecutionAuthority(decoded)).toBe(true)
    expect(decodeDurableExecutionAuthority(JSON.parse(encodeDurableExecutionAuthority(authority)))).toEqual(authority)
    expect(encodeDurableExecutionAuthority(authority)).toBe(encodeDurableExecutionAuthority(decoded))
  })

  it("treats null, undefined and empty as no authority", () => {
    expect(decodeStoredExecutionAuthority(null)).toBeNull()
    expect(decodeStoredExecutionAuthority(undefined)).toBeNull()
    expect(decodeStoredExecutionAuthority("")).toBeNull()
  })

  it("reuses the existing provenance validator", () => {
    const bad = mutable(testAuthority(TENANT_A))
    ;(bad.provenance as Record<string, unknown>).grantId = ""
    expect(() => validateDurableExecutionAuthority(bad)).toThrow(/grantId/)
  })

  it.each([
    ["non-object", 1, /object/],
    ["wrong format", { format: "x" }, 'Execution authority refused: the stored value is not in the authority format, so it cannot be trusted. Fix: re-enqueue the record from a trusted operation so it gets fresh authority.'],
    ["unknown future version", { ...mutable(testAuthority(TENANT_A)), formatVersion: 2 }, /version 2 is not supported/],
    ["unknown field", { ...mutable(testAuthority(TENANT_A)), extra: 1 }, /unknown field "extra"/],
    ["bad scope id", { ...mutable(testAuthority(TENANT_A)), scopeId: "nope" }, /scope identity/],
    ["bad issuedAt", { ...mutable(testAuthority(TENANT_A)), issuedAt: "yesterday" }, /issuedAt/],
    ["bad version", { ...mutable(testAuthority(TENANT_A)), definitionVersion: 0 }, /definitionVersion/],
    ["bad rule", { ...mutable(testAuthority(TENANT_A)), definitionVersionRule: "any" }, /definitionVersionRule/],
    ["bad causation", { ...mutable(testAuthority(TENANT_A)), causation: { kind: "cron" } }, /causation kind/],
    ["causation extra", { ...mutable(testAuthority(TENANT_A)), causation: { kind: "job", jobId: "j", x: 1 } }, /unknown field/],
    ["blank causation id", { ...mutable(testAuthority(TENANT_A)), causation: { kind: "schedule", scheduleId: " " } }, /scheduleId/],
    ["bad basis", { ...mutable(testAuthority(TENANT_A)), basis: { kind: "magic" } }, /basis kind/],
    ["blank system reason", { ...mutable(testAuthority(TENANT_A)), basis: { kind: "system", reason: "" } }, /reason/],
    ["bad revalidation kind", { ...mutable(testAuthority(TENANT_A)), revalidation: { kind: "sometimes" } }, /revalidation kind/],
    ["bad revalidation method", { ...mutable(testAuthority(TENANT_A)), revalidation: { kind: "revalidate-on-run", method: "vibes" } }, /method/],
    ["facts method without plan basis", { ...mutable(testAuthority(TENANT_A)), revalidation: { kind: "revalidate-on-run", method: "authorization-facts" } }, /authorization-plan basis/],
    ["widening scope", { ...mutable(testAuthority(TENANT_A)), scope: TENANT_B, scopeId: decodeScopeId(TENANT_B) }, /widen or rebind/],
  ])("rejects %s", (_name, value, message) => {
    expect(() => validateDurableExecutionAuthority(value)).toThrow(message)
  })

  it("rejects an oversized encoding", () => {
    const big = mutable(testAuthority(TENANT_A, { basis: { kind: "grant" } }))
    big.basis = { kind: "system", reason: "r" }
    ;(big.provenance as Record<string, unknown>).reason = "x".repeat(MAX_DURABLE_EXECUTION_AUTHORITY_BYTES)
    expect(() => validateDurableExecutionAuthority(big)).toThrow(/maximum|exceeds/)
    expect(() => decodeDurableExecutionAuthority("x".repeat(MAX_DURABLE_EXECUTION_AUTHORITY_BYTES + 1))).toThrow(/larger than/)
  })

  it("rejects malformed stored text and over-long identifiers", () => {
    expect(() => decodeDurableExecutionAuthority("{not json")).toThrow()
    const long = mutable(testAuthority(TENANT_A))
    long.causation = { kind: "job", jobId: "j".repeat(600) }
    expect(() => validateDurableExecutionAuthority(long)).toThrow(/exceeds 512 bytes/)
  })

  it("rejects too many dynamic facts and malformed policy evidence", () => {
    const facts = Array.from({ length: 65 }, (_, i) => ({ factKey: `f${i}`, version: "1", observedAt: "2026-01-01T00:00:00.000Z", revalidation: { kind: "transaction-check", checkKey: "c" } }))
    const base = mutable(testAuthority(TENANT_A))
    base.basis = { kind: "authorization-plan", action: "a", policy: { key: "k", version: 1, digest: "d" }, dynamicFacts: facts }
    expect(() => validateDurableExecutionAuthority(base)).toThrow(/at most 64/)
    base.basis = { kind: "authorization-plan", action: "a", policy: { key: "k", version: 0, digest: "d" }, dynamicFacts: [] }
    expect(() => validateDurableExecutionAuthority(base)).toThrow(/policy.version/)
    base.basis = { kind: "authorization-plan", action: "a", policy: "p", dynamicFacts: [] }
    expect(() => validateDurableExecutionAuthority(base)).toThrow(/policy must be an object/)
  })
})

function decodeScopeId(scope: typeof TENANT_B): string {
  return (testAuthority(scope) as DurableExecutionAuthorityV1).scopeId
}

describe("issuing authority", () => {
  it("is frozen, validated, and independent of the caller's objects", () => {
    const provenance = testProvenance(TENANT_A)
    const authority = createDurableExecutionAuthority({ from: { provenance }, causation: { kind: "operation", operationId: "op" }, basis: { kind: "grant" }, definitionVersion: 3, now: NOW })
    expect(Object.isFrozen(authority)).toBe(true)
    expect(authority.definitionVersionRule).toBe("exact")
    expect(authority.revalidation).toEqual({ kind: "none" })
    expect(authority.issuedAt).toBe(NOW.toISOString())
    expect(authority.scope).toEqual(TENANT_A)
  })

  it("refuses a request context that is not frozen and validated", () => {
    expect(() => createDurableExecutionAuthority({ from: { request: { authority: {} } as never }, causation: { kind: "operation", operationId: "op" }, basis: { kind: "grant" }, definitionVersion: 1 })).toThrow(/frozen/)
  })

  it("captures from a frozen request", () => {
    const provenance = testProvenance(TENANT_A, "alice")
    const request = Object.freeze({
      authority: Object.freeze({
        identity: Object.freeze({ actor: provenance.actor, subject: provenance.subject }),
        grant: Object.freeze({ grantId: provenance.grantId, source: provenance.source, target: provenance.target, purpose: "p", reason: "r", issuedAt: provenance.issuedAt, policy: provenance.policy, delegationChain: [], impersonation: { kind: "none" } }),
        correlationId: "corr", causationId: "cause",
      }),
    }) as never
    const authority = createDurableExecutionAuthority({ from: { request }, causation: { kind: "operation", operationId: "op" }, basis: { kind: "grant" }, definitionVersion: 1, now: NOW })
    expect(authority.provenance.actor.id).toBe("alice")
    expect(authority.provenance.causationId).toBe("cause")
  })

  it("never issues from an expired grant, and never widens scope", () => {
    const expired = { ...testProvenance(TENANT_A), expiresAt: "2026-01-02T00:00:00.000Z" }
    expect(() => createDurableExecutionAuthority({ from: { provenance: expired }, causation: { kind: "operation", operationId: "o" }, basis: { kind: "grant" }, definitionVersion: 1, now: NOW })).toThrow(/expired/)
    expect(() => createDurableExecutionAuthority({ from: { provenance: testProvenance(TENANT_A) }, scope: TENANT_B, causation: { kind: "operation", operationId: "o" }, basis: { kind: "grant" }, definitionVersion: 1, now: NOW })).toThrow(/widen/)
    expect(() => createDurableExecutionAuthority({ from: { provenance: testProvenance(TENANT_A) }, causation: { kind: "operation", operationId: "o" }, basis: { kind: "grant" }, definitionVersion: 1, now: new Date(Number.NaN) })).toThrow(/issue time/)
  })

  it("lets a platform grant issue a narrower tenant authority", () => {
    const platform = { kind: "platform", platformKey: "main" } as const
    const authority = testAuthority(TENANT_A, { provenanceScope: platform })
    expect(authority.scope).toEqual(TENANT_A)
    expect(authority.provenance.target.scope).toEqual(platform)
  })

  it("derives a child that keeps identity, scope and basis and changes causation", () => {
    const parent = testAuthority(TENANT_A, { basis: { kind: "system", reason: "r" }, revalidation: { kind: "revalidate-on-run", method: "authorizer" } })
    const child = deriveDurableExecutionAuthority(parent, { causation: { kind: "schedule", scheduleId: "s1" }, definitionVersion: 2, now: NOW })
    expect(child.provenance).toEqual(parent.provenance)
    expect(child.scope).toEqual(parent.scope)
    expect(child.basis).toEqual(parent.basis)
    expect(child.revalidation).toEqual(parent.revalidation)
    expect(child.causation).toEqual({ kind: "schedule", scheduleId: "s1" })
    expect(child.definitionVersion).toBe(2)
    expect(() => deriveDurableExecutionAuthority({ ...parent, formatVersion: 9 } as never, { causation: { kind: "job", jobId: "j" }, definitionVersion: 1 })).toThrow(/version/)
    expect(() => deriveDurableExecutionAuthority(parent, { causation: { kind: "job", jobId: "j" }, definitionVersion: 1, now: new Date(Number.NaN) })).toThrow(/issue time/)
  })

  it("records the plan as the basis", () => {
    expect(executionAuthorityBasisFromPlan(undefined)).toEqual({ kind: "grant" })
    const plan = createUnrestrictedMutationPlan({ identity: { actor: testProvenance(TENANT_A).actor, subject: testProvenance(TENANT_A).subject }, scope: TENANT_A, writableFields: new Set(["a"]) })
    expect(executionAuthorityBasisFromPlan(plan)).toEqual({ kind: "authorization-plan", action: "unrestricted-mutation", policy: { key: "core.unrestricted-mutation", version: 1, digest: "unrestricted-mutation" }, dynamicFacts: [] })
  })
})

describe("enqueue gate: authority is never taken from caller data", () => {
  const job = { executionScope: TENANT_A, jobVersion: 1 }
  it("accepts only issued authority for the exact scope and version", () => {
    const authority = testAuthority(TENANT_A)
    expect(encodeEnqueueAuthority(undefined, job)).toBeNull()
    expect(JSON.parse(encodeEnqueueAuthority(authority, job)!)).toEqual(JSON.parse(JSON.stringify(authority)))
  })
  it("rejects forged, spread, JSON-parsed and decoded copies", () => {
    const authority = testAuthority(TENANT_A)
    expect(() => encodeEnqueueAuthority({ ...authority }, job)).toThrow(/issued by createDurableExecutionAuthority/)
    expect(() => encodeEnqueueAuthority(JSON.parse(JSON.stringify(authority)) as never, job)).toThrow(/issued/)
    expect(() => encodeEnqueueAuthority(decodeDurableExecutionAuthority(encodeDurableExecutionAuthority(authority)), job)).toThrow(/issued/)
    expect(() => encodeEnqueueAuthority({ forged: true } as never, job)).toThrow(/issued/)
  })
  it("rejects another tenant's authority and another definition version", () => {
    expect(() => encodeEnqueueAuthority(testAuthority(TENANT_B), job)).toThrow(/different execution scope/)
    expect(() => encodeEnqueueAuthority(testAuthority(TENANT_A, { definitionVersion: 2 }), job)).toThrow(/definition version 2/)
  })
  it("applies the same gate to workflow start", () => {
    const input = { executionScope: TENANT_A, workflowVersion: 1 }
    expect(encodeStartAuthority(input)).toBeNull()
    expect(encodeStartAuthority({ ...input, authority: testAuthority(TENANT_A) })).toContain("framework.execution-authority")
    expect(() => encodeStartAuthority({ ...input, authority: testAuthority(TENANT_B) })).toThrow(/different execution scope/)
    expect(() => encodeStartAuthority({ ...input, authority: { ...testAuthority(TENANT_A) } })).toThrow(/issued/)
    expect(() => encodeStartAuthority({ ...input, authority: testAuthority(TENANT_A, { definitionVersion: 3 }) })).toThrow(/definition version 3/)
  })
})

describe("run authority derives only from stored authority", () => {
  const run = (over: Partial<Parameters<typeof resolveRunAuthority>[0]> = {}) => resolveRunAuthority({ stored: testAuthority(TENANT_A, { actorId: "alice", definitionVersionRule: "exact" }), recordScope: TENANT_A, recordDefinitionVersion: 1, runDefinitionVersion: 1, ...over })

  it("uses the stored identity and scope", () => {
    const context = run()
    expect(context.source).toBe("stored")
    expect(context.identity.actor.id).toBe("alice")
    expect(context.scope).toEqual(TENANT_A)
    expect(context.authority).toBeDefined()
  })
  it("fails closed without authority", () => {
    expect(() => run({ stored: null })).toThrow(DurableExecutionAuthorityError)
    expect(() => run({ stored: undefined })).toThrow(/AUTHORITY_MISSING/)
  })
  it("has no legacy opt-in: a record without authority is refused whatever the arguments say", () => {
    const error = (() => { try { run({ stored: null, legacy: { mode: "system-identity", identityId: "migration-bot" } } as never) } catch (e) { return e as DurableExecutionAuthorityError } return undefined })()
    expect(error).toBeInstanceOf(DurableExecutionAuthorityError)
    expect(error).toMatchObject({ code: "AUTHORITY_MISSING", kind: "permanent" })
    expect(error!.message).toMatch(/never run/)
  })
  it("rejects tenant A authority in tenant B scope", () => {
    expect(() => run({ recordScope: TENANT_B })).toThrow(/AUTHORITY_SCOPE_MISMATCH/)
    expect(() => run({ recordScope: SYSTEM })).toThrow(/AUTHORITY_SCOPE_MISMATCH/)
  })
  it("rejects an invalid stored authority", () => {
    expect(() => run({ stored: { ...testAuthority(TENANT_A), formatVersion: 7 } as never })).toThrow(/AUTHORITY_INVALID/)
  })
  it("applies the definition version rule", () => {
    expect(() => run({ runDefinitionVersion: 2 })).toThrow(/AUTHORITY_DEFINITION_VERSION_MISMATCH/)
    expect(() => run({ recordDefinitionVersion: 2 })).toThrow(/AUTHORITY_DEFINITION_VERSION_MISMATCH/)
    const atLeast = testAuthority(TENANT_A, { definitionVersion: 2, definitionVersionRule: "at-least" })
    expect(run({ stored: atLeast, recordDefinitionVersion: 2, runDefinitionVersion: 3 }).source).toBe("stored")
    expect(() => run({ stored: atLeast, recordDefinitionVersion: 2, runDefinitionVersion: 1 })).toThrow(/AUTHORITY_DEFINITION_VERSION_MISMATCH/)
    expect(run({ stored: atLeast, recordDefinitionVersion: 2, runDefinitionVersion: 5 }).source).toBe("stored")
  })
})

describe("job dispatcher authority", () => {
  const tenantJob = (over: Partial<StoredJob> = {}): StoredJob => storedJob({ executionScope: TENANT_A, scope: "tenant", tenantId: "a", ...over })

  function run(job: StoredJob, config: Record<string, unknown> = {}) {
    const markFailed = vi.fn(async (..._args: unknown[]) => ({ applied: true as const }))
    const execute = vi.fn(async (..._args: unknown[]) => ({ success: true as const }))
    const claimDue = vi.fn(async (..._args: unknown[]) => [asReserved(job)])
    const store = {
      enqueue: vi.fn(), getById: vi.fn(), getByCorrelationId: vi.fn(), getLatestPriorScheduleExecution: vi.fn(), getByIdempotencyKey: vi.fn(), cancel: vi.fn(), findPending: vi.fn(), ...reserveStartFixture(),
      claimDue, renewLease: vi.fn(async () => true), markSucceeded: vi.fn(async () => ({ applied: true as const })), markRetrying: vi.fn(async () => ({ applied: true as const })), markFailed,
    }
    const reg = createJobRegistry()
    reg.register(definition({ type: "job", version: 1, scope: "tenant", execute }))
    const warn: unknown[] = []
    const telemetry = { emit: (event: unknown) => { warn.push(event) } }
    return dispatchDueJobs({ store: store as never, registry: reg, workerId: "w1", leaseDurationMs: 900, claimLimit: 5, requester: { scope: "system" }, telemetry, ...config } as never).then((result) => ({ result, markFailed, execute, warn, claimDue }))
  }

  it("builds the run context from the stored authority", async () => {
    const { result, execute } = await run(tenantJob({ authority: testAuthority(TENANT_A, { actorId: "alice" }) }))
    expect(result.succeeded).toBe(1)
    const context = execute.mock.calls[0]![0] as { authority: { source: string; identity: { actor: { id: string } } }; executionScope: unknown }
    expect(context.authority.source).toBe("stored")
    expect(context.authority.identity.actor.id).toBe("alice")
    expect(context.executionScope).toEqual(TENANT_A)
  })

  it("dead-letters a job with no authority without running the handler", async () => {
    const { result, markFailed, execute } = await run(tenantJob({ authority: null }))
    expect(execute).not.toHaveBeenCalled()
    expect(result.deadLettered).toBe(1)
    expect(markFailed.mock.calls[0]![0]).toMatchObject({ status: "dead_letter", error: expect.stringContaining("AUTHORITY_MISSING") })
  })

  it("has no legacyAuthority option: an authority-less job is dead-lettered and reported even when the option is passed", async () => {
    const { result, markFailed, execute } = await run(tenantJob({ authority: null }), { legacyAuthority: { mode: "system-identity", identityId: "migration-bot" } })
    expect(execute).not.toHaveBeenCalled()
    expect(result.succeeded).toBe(0)
    expect(result.deadLettered).toBe(1)
    expect(result.errors).toEqual([expect.objectContaining({ jobId: "job-1", action: "dead_letter", error: expect.stringContaining("AUTHORITY_MISSING") })])
    expect(markFailed.mock.calls[0]![0]).toMatchObject({ status: "dead_letter", error: expect.stringContaining("AUTHORITY_MISSING") })
  })

  it("always asks the store to claim only jobs that carry authority", async () => {
    const { claimDue } = await run(tenantJob({ authority: testAuthority(TENANT_A) }))
    expect(claimDue).toHaveBeenCalledWith(expect.objectContaining({ requireAuthority: true }))
  })

  it("fails closed when tenant A authority sits on a tenant B job", async () => {
    const { result, markFailed, execute } = await run(tenantJob({ executionScope: TENANT_B, tenantId: "b", authority: testAuthority(TENANT_A) }))
    expect(execute).not.toHaveBeenCalled()
    expect(result.deadLettered).toBe(1)
    expect(markFailed.mock.calls[0]![0]).toMatchObject({ error: expect.stringContaining("AUTHORITY_SCOPE_MISMATCH") })
  })

  it("fails closed on a definition version mismatch", async () => {
    const { result, markFailed } = await run(tenantJob({ authority: testAuthority(TENANT_A, { definitionVersion: 2 }) }))
    expect(result.deadLettered).toBe(1)
    expect(markFailed.mock.calls[0]![0]).toMatchObject({ error: expect.stringContaining("AUTHORITY_DEFINITION_VERSION_MISMATCH") })
  })

  it("revalidates on run and fails closed on denial, error, or a missing revalidator", async () => {
    const policy = { revalidation: { kind: "revalidate-on-run", method: "identity-active" } } as const
    const allow: ExecutionAuthorityRevalidator = { revalidate: vi.fn(async () => true) }
    const ok = await run(tenantJob({ authority: testAuthority(TENANT_A, policy) }), { authorityRevalidator: allow })
    expect(ok.result.succeeded).toBe(1)
    expect(allow.revalidate).toHaveBeenCalledWith(expect.objectContaining({ method: "identity-active", work: { kind: "job", id: "job-1", type: "job", version: 1 } }))
    const denied = await run(tenantJob({ authority: testAuthority(TENANT_A, policy) }), { authorityRevalidator: { revalidate: async () => false } })
    expect(denied.execute).not.toHaveBeenCalled()
    expect(denied.markFailed.mock.calls[0]![0]).toMatchObject({ status: "dead_letter", error: expect.stringContaining("AUTHORITY_REVALIDATION_DENIED") })
    const thrown = await run(tenantJob({ authority: testAuthority(TENANT_A, policy) }), { authorityRevalidator: { revalidate: async () => { throw new Error("idp down") } } })
    expect(thrown.markFailed.mock.calls[0]![0]).toMatchObject({ error: expect.stringContaining("idp down") })
    const missing = await run(tenantJob({ authority: testAuthority(TENANT_A, policy) }))
    expect(missing.markFailed.mock.calls[0]![0]).toMatchObject({ error: expect.stringContaining("AUTHORITY_REVALIDATOR_MISSING") })
  })

  it("does not revalidate a policy of none", async () => {
    const revalidate = vi.fn(async (..._a: unknown[]) => false)
    const { result } = await run(tenantJob({ authority: testAuthority(TENANT_A) }), { authorityRevalidator: { revalidate } })
    expect(result.succeeded).toBe(1)
    expect(revalidate).not.toHaveBeenCalled()
  })
})

describe("fact-backed revalidator", () => {
  const facts = [{ factKey: "membership", version: "3", observedAt: "2026-01-01T00:00:00.000Z", revalidation: { kind: "transaction-check", checkKey: "member" } as const }, { factKey: "pred", version: "1", observedAt: "2026-01-01T00:00:00.000Z", revalidation: { kind: "mutation-predicate", field: "x", expectedValue: 1 } as const }]
  const authority = testAuthority(TENANT_A, { basis: { kind: "authorization-plan", action: "orders.ship", policy: { key: "p", version: 2, digest: "dg" }, dynamicFacts: facts }, revalidation: { kind: "revalidate-on-run", method: "authorization-facts" } })
  const work = { kind: "job", id: "j1", type: "t", version: 1 } as const

  it("replays recorded facts through the existing revalidator, skipping mutation predicates", async () => {
    const revalidate = vi.fn(async (..._a: unknown[]) => true)
    const revalidator = createFactBackedAuthorityRevalidator({ facts: { revalidate }, persistence: {} as never })
    expect(await revalidator.revalidate({ authority, method: "authorization-facts", work })).toBe(true)
    expect(revalidate).toHaveBeenCalledTimes(1)
    expect(revalidate.mock.calls[0]![0]).toMatchObject({ fact: { factKey: "membership" }, operationId: "op-1", plan: { action: "orders.ship", policy: { key: "p", version: 2 } } })
  })
  it("denies when a fact no longer holds", async () => {
    const revalidator = createFactBackedAuthorityRevalidator({ facts: { revalidate: async () => false }, persistence: {} as never })
    expect(await revalidator.revalidate({ authority, method: "authorization-facts", work })).toBe(false)
  })
  it("denies the facts method without a plan basis and delegates other methods to the host", async () => {
    const revalidator = createFactBackedAuthorityRevalidator({ facts: { revalidate: async () => true }, persistence: {} as never })
    expect(await revalidator.revalidate({ authority: testAuthority(TENANT_A), method: "authorization-facts", work })).toBe(false)
    expect(await revalidator.revalidate({ authority, method: "identity-active", work })).toBe(false)
    const host = { revalidate: vi.fn(async () => true) }
    const withHost = createFactBackedAuthorityRevalidator({ facts: { revalidate: async () => false }, persistence: {} as never, hostRevalidator: host })
    expect(await withHost.revalidate({ authority, method: "authorizer", work })).toBe(true)
    expect(host.revalidate).toHaveBeenCalled()
  })
  it("uses the work id as operation id when not caused by an operation", async () => {
    const revalidate = vi.fn(async (..._a: unknown[]) => true)
    const child = deriveDurableExecutionAuthority(authority, { causation: { kind: "schedule", scheduleId: "s" }, definitionVersion: 1, now: NOW })
    await createFactBackedAuthorityRevalidator({ facts: { revalidate }, persistence: {} as never }).revalidate({ authority: child, method: "authorization-facts", work, signal: new AbortController().signal })
    expect(revalidate.mock.calls[0]![0]).toMatchObject({ operationId: "job:j1" })
  })
})

describe("workflow dispatcher authority", () => {
  function instance(over: Record<string, unknown> = {}) {
    return { id: "wf", workflowType: "order", workflowVersion: 1, executionScope: TENANT_A, status: "pending", currentStep: "a", variables: {}, stepAttempt: 1, compensationStack: [], waitingSignal: null, wakeAt: null, outcome: null, revision: 1, leaseOwner: "w", claimToken: "t", leaseExpiresAt: new Date(Date.now() + 60_000), createdAt: new Date(), updatedAt: new Date(), ...over }
  }
  async function run(inst: Record<string, unknown>, options: Record<string, unknown> = {}) {
    const seen: unknown[] = []
    const commits: Record<string, unknown>[] = []
    const store = {
      start: vi.fn(), get: vi.fn(), cancel: vi.fn(), deliverSignal: vi.fn(),
      claimDue: vi.fn(async () => [{ instance: inst, workerId: "w", claimToken: "t" }]),
      assertLease: vi.fn(async () => true), renewLease: vi.fn(async () => true),
      commit: vi.fn(async (_f: unknown, next: Record<string, unknown>) => { commits.push(next); return true }),
    }
    const definitionValue = { type: "order", version: 1, initialStep: "a", decodeVariables: (v: unknown) => v as Record<string, unknown>, steps: { a: { name: "a", datasource: "d", execute: async (context: unknown) => { seen.push(context); return { kind: "complete" as const } } } } }
    const registry = { get: () => definitionValue, decode: (_t: string, _v: number, variables: Record<string, unknown>) => ({ definition: definitionValue, variables }), register: vi.fn(), list: () => [definitionValue] }
    const result = await dispatchWorkflows({ store: store as never, registry: registry as never, workerId: "w", claimLimit: 1, leaseDurationMs: 1000, ...options } as never)
    return { result, seen, commits }
  }

  it("runs steps under the stored authority", async () => {
    const { result, seen } = await run(instance({ authority: testAuthority(TENANT_A, { actorId: "alice" }) }))
    expect(result.advanced).toBe(1)
    expect((seen[0] as { authority: { source: string; identity: { actor: { id: string } } } }).authority).toMatchObject({ source: "stored", identity: { actor: { id: "alice" } } })
  })
  it("fails an instance with no authority with a clear code, without running the step", async () => {
    const { result, seen, commits } = await run(instance())
    expect(seen).toHaveLength(0)
    expect(result.failed).toBe(1)
    expect((commits[0]!.failure as { code: string }).code).toBe("AUTHORITY_MISSING")
  })
  it("has no legacyAuthority option: an authority-less instance fails closed even when the option is passed", async () => {
    const { result, seen, commits } = await run(instance(), { legacyAuthority: { mode: "system-identity", identityId: "migration-bot" } })
    expect(seen).toHaveLength(0)
    expect(result.advanced).toBe(0)
    expect(result.failed).toBe(1)
    expect((commits[0]!.failure as { code: string }).code).toBe("AUTHORITY_MISSING")
  })
  it("rejects another tenant's authority and a denied revalidation", async () => {
    const wrong = await run(instance({ authority: testAuthority(TENANT_B) }))
    expect((wrong.commits[0]!.failure as { code: string }).code).toBe("AUTHORITY_SCOPE_MISMATCH")
    const policy = testAuthority(TENANT_A, { revalidation: { kind: "revalidate-on-run", method: "authorizer" } })
    const denied = await run(instance({ authority: policy }), { authorityRevalidator: { revalidate: async () => false } })
    expect(denied.seen).toHaveLength(0)
    expect((denied.commits[0]!.failure as { code: string }).code).toBe("AUTHORITY_REVALIDATION_DENIED")
    const granted = await run(instance({ authority: policy }), { authorityRevalidator: { revalidate: async () => true } })
    expect(granted.result.advanced).toBe(1)
  })
})

describe("captureExecutionAuthority on a mutation operation context", () => {
  const instant = "2026-09-10T00:00:00.000Z"
  const scope = { kind: "tenant", tenantId: "tenant-1" } as const
  const actor = { id: "u1", kind: "human", authentication: { kind: "authenticated", method: "session", authenticatedAt: instant } } as const
  function request(): RequestContext {
    const authority = {
      identity: { actor, subject: actor }, correlationId: "corr-1",
      grant: { grantId: "grant-1", source: { kind: "route", routeKey: "orders.ship" }, target: { scope, scopeId: encodeExecutionScopeId(scope) }, purpose: "ship", reason: "request", issuedAt: instant, policy: { policyKey: "p", policyVersion: 1, policyDigest: "d", evaluatedAt: instant, authorizationModel: "snapshot" }, delegationChain: [], impersonation: { kind: "none" } },
    }
    return freezeRequestContext({ requestId: "r1", correlationId: "corr-1", identity: authority.identity, scope, scopeId: encodeExecutionScopeId(scope), authority, route: { routeKey: "orders.ship", definitionVersion: 1, operationKey: "orders.ship" }, signal: new AbortController().signal } as never, new Date("2026-09-10T01:00:00.000Z"))
  }
  const provider = { dialect: "fixture", capabilities: { interactiveTransactions: false, atomicBatch: false, returningInsert: false, readSessions: false, jsonQueries: false, exactDecimal: false, persistentConnection: false }, repository: () => ({}) } as never

  it("captures the identity, scope and causation from the operation's request, never from the caller", () => {
    const run = createOperationRunContext(createOperationContext({ persistence: provider, runtimeCapabilities: { deferredExecution: true, cache: false }, request: request() }), { operationId: "op-77" })
    const plan = createUnrestrictedMutationPlan({ identity: { actor, subject: actor }, scope, writableFields: new Set(["a"]) })
    const authority = createMutationOperationContext(run, undefined, plan).captureExecutionAuthority({ definitionVersion: 2, revalidation: { kind: "revalidate-on-run", method: "authorizer" } })
    // The unrestricted plan records no dynamic fact, so fact revalidation would have nothing to recheck: refused at capture.
    expect(() => createMutationOperationContext(run, undefined, plan).captureExecutionAuthority({ definitionVersion: 2, revalidation: { kind: "revalidate-on-run", method: "authorization-facts" } })).toThrow(/requires a dynamic fact that can be rechecked at run time/)
    expect(authority.provenance.actor.id).toBe("u1")
    expect(authority.scope).toEqual(scope)
    expect(authority.causation).toEqual({ kind: "operation", operationId: "op-77", operationKey: "orders.ship" })
    expect(authority.basis).toMatchObject({ kind: "authorization-plan", action: "unrestricted-mutation" })
    expect(authority.definitionVersion).toBe(2)
    const noPlan = createMutationOperationContext(run).captureExecutionAuthority({ definitionVersion: 1 })
    expect(noPlan.basis).toEqual({ kind: "grant" })
    expect(noPlan.definitionVersionRule).toBe("exact")
    expect(() => createMutationOperationContext(run).captureExecutionAuthority({ definitionVersion: 1, scope: { kind: "tenant", tenantId: "tenant-2" } })).toThrow(/widen/)
  })

  it("throws without a request: there is no ambient fallback", () => {
    const run = createOperationRunContext(createOperationContext({ persistence: provider, runtimeCapabilities: { deferredExecution: true, cache: false } }))
    expect(() => createMutationOperationContext(run).captureExecutionAuthority({ definitionVersion: 1 })).toThrow(/request context/)
  })
})

describe("inbox replay authority", () => {
  const scope = TENANT_A
  const requestedBy = testProvenance(scope, "operator")
  const record = (): InboxRecord => ({
    messageId: "m1", consumerKey: "c1", consumerDefinitionVersion: 1, scopeId: testAuthority(scope).scopeId, state: "dead_lettered", attempt: 3, replayGeneration: 0, claim: null,
    firstObservedAt: "2026-01-01T00:00:00.000Z", lastObservedAt: "2026-01-01T00:00:00.000Z", eventFormatVersion: 1, eventPayloadVersion: 1, originalProvenance: requestedBy,
    replay: { kind: "original-delivery" }, history: [],
  })
  const replayAuthority = (over: Parameters<typeof testAuthority>[1] = {}) => testAuthority(scope, { actorId: "operator", causation: { kind: "replay", consumerKey: "c1", messageId: "m1" }, ...over })
  const replay = (authority?: DurableExecutionAuthorityV1, rec = record()) => replayInboxRecord(rec, { requestedBy, reason: "retry", now: NOW, ...(authority ? { authority } : {}) })

  it("records the replay authority on the replayed record", () => {
    const authority = replayAuthority()
    expect(replay(authority).replay).toMatchObject({ kind: "replayed", replayGeneration: 1, authority })
    expect("authority" in (replay().replay as object)).toBe(false)
  })
  it("refuses forged, other-scope, wrongly caused and other-requester authority", () => {
    expect(() => replay({ ...replayAuthority() })).toThrow(/issued by createDurableExecutionAuthority/)
    expect(() => replay(testAuthority(TENANT_B, { actorId: "operator", causation: { kind: "replay", consumerKey: "c1", messageId: "m1" } }))).toThrow(/different scope/)
    expect(() => replay(replayAuthority({ causation: { kind: "replay", consumerKey: "c1", messageId: "other" } }))).toThrow(/caused by this replay/)
    expect(() => replay(replayAuthority({ causation: { kind: "job", jobId: "j" } }))).toThrow(/caused by this replay/)
    expect(() => replay(replayAuthority({ actorId: "someone-else" }))).toThrow(/requester's provenance/)
  })
})

describe("upgrade safety: authority-less rows are never claimed", () => {
  const LEGACY = { mode: "system-identity", identityId: "bot" } as const
  function jobRun(config: Record<string, unknown>, waiting?: number) {
    const claimDue = vi.fn(async (..._args: unknown[]) => [] as never[])
    const countWithoutAuthority = vi.fn(async (..._args: unknown[]) => waiting ?? 0)
    const events: Array<{ name?: string; severity?: string; attributes?: Record<string, unknown>; message?: string }> = []
    const store = { claimDue, ...reserveStartFixture(), ...(waiting === undefined ? {} : { countWithoutAuthority }) }
    return dispatchDueJobs({ store: store as never, registry: createJobRegistry(), workerId: "w", leaseDurationMs: 900, claimLimit: 5, requester: { scope: "system" }, telemetry: { emit: (event: never) => { events.push(event) } }, ...config } as never).then(() => ({ claimDue, countWithoutAuthority, events }))
  }
  it("always asks the store for authority-bearing jobs only; a legacyAuthority option changes nothing", async () => {
    expect((await jobRun({})).claimDue.mock.calls[0]![0]).toMatchObject({ requireAuthority: true })
    expect((await jobRun({ legacyAuthority: LEGACY })).claimDue.mock.calls[0]![0]).toMatchObject({ requireAuthority: true })
  })
  it("warns with the count of waiting authority-less jobs, and only when it matters", async () => {
    const warned = await jobRun({}, 3)
    expect(JSON.stringify(warned.events)).toContain("Jobs without execution authority are waiting")
    expect(JSON.stringify(warned.events)).toContain('"waiting":3')
    expect(JSON.stringify((await jobRun({}, 0)).events)).not.toContain("without execution authority")
    const opted = await jobRun({ legacyAuthority: LEGACY }, 5)
    expect(JSON.stringify(opted.events)).toContain("Jobs without execution authority are waiting")
    const failing = await jobRun({}, 1)
    expect(failing.countWithoutAuthority).toHaveBeenCalledOnce()
  })
  it("reports a failed count instead of reading it as nothing waiting", async () => {
    const events: Array<Record<string, unknown>> = []
    const store = { claimDue: vi.fn(async () => []), ...reserveStartFixture(), countWithoutAuthority: vi.fn(async () => { throw new Error("store is down") }) }
    await expect(dispatchDueJobs({ store: store as never, registry: createJobRegistry(), workerId: "w", leaseDurationMs: 900, claimLimit: 5, requester: { scope: "system" }, telemetry: { emit: (event: never) => { events.push(event) } } } as never)).resolves.toMatchObject({ claimed: 0 })
    expect(JSON.stringify(events)).toContain("Could not count jobs waiting without execution authority")
    expect(JSON.stringify(events)).toContain("store is down")
  })
  it("workflow dispatcher reports the waiting authority-less instances exactly, and only when there are some", async () => {
    const dispatchWith = async (countWithoutAuthority: (() => Promise<number>) | undefined, telemetry: boolean) => {
      const events: Array<{ name: string; severity: string; attributes: Record<string, unknown> }> = []
      const store = { claimDue: vi.fn(async () => [] as never[]), ...(countWithoutAuthority ? { countWithoutAuthority } : {}) }
      await dispatchWorkflows({ store: store as never, registry: {} as never, workerId: "w", claimLimit: 1, leaseDurationMs: 1000, ...(telemetry ? { telemetry: { emit: (event: never) => { events.push(event) } } } : {}) } as never)
      return events
    }
    const waiting = await dispatchWith(async () => 3, true)
    expect(waiting).toEqual([expect.objectContaining({ name: "workflow.dispatch.instances_without_authority", severity: "warn", attributes: expect.objectContaining({ component: "workflow", waiting: 3 }) })])
    expect(await dispatchWith(async () => 0, true)).toEqual([])
    await expect(dispatchWith(async () => 3, false)).resolves.toEqual([])
    const failed = await dispatchWith(async () => { throw new TypeError("count down") }, true)
    expect(failed).toEqual([expect.objectContaining({ name: "workflow.dispatch.authority_count_failed", severity: "warn", attributes: expect.objectContaining({ component: "workflow", errorName: "TypeError" }) })])
    const unnamed = await dispatchWith(async () => { throw "boom" }, true)
    expect(unnamed).toEqual([expect.objectContaining({ name: "workflow.dispatch.authority_count_failed", attributes: expect.objectContaining({ errorName: "unknown" }) })])
    await expect(dispatchWith(async () => { throw new Error("count down") }, false)).resolves.toEqual([])
  })
  it("workflow dispatcher claims with requireAuthority and warns", async () => {
    const run = async (options: Record<string, unknown>, waiting: number) => {
      const claimDue = vi.fn(async (..._args: unknown[]) => [] as never[])
      const events: unknown[] = []
      await dispatchWorkflows({ store: { claimDue, countWithoutAuthority: async () => waiting } as never, registry: {} as never, workerId: "w", claimLimit: 1, leaseDurationMs: 1000, telemetry: { emit: (event: never) => { events.push(event) } }, ...options } as never)
      return { claimDue, events }
    }
    const strict = await run({}, 2)
    expect(strict.claimDue.mock.calls[0]![0]).toMatchObject({ requireAuthority: true })
    expect(JSON.stringify(strict.events)).toContain("workflow.dispatch.instances_without_authority")
    const opted = await run({ legacyAuthority: LEGACY }, 2)
    expect(opted.claimDue.mock.calls[0]![0]).toMatchObject({ requireAuthority: true })
    expect(JSON.stringify(opted.events)).toContain("workflow.dispatch.instances_without_authority")
  })
})

describe("the principals of a key's stored authority at a request boundary", () => {
  const restriction = { keyId: "key-1", operations: [], actions: [] }
  const principal = { id: "svc", kind: "service", authentication: { kind: "authenticated", method: "xonava-api-key", authenticatedAt: "2026-01-01T00:00:00.000Z", restriction } } as const
  const scope = { kind: "tenant", tenantId: "t1" } as const
  const run = () => {
    const issued = createDurableExecutionAuthority({
      from: {
        provenance: {
          format: "framework.authority-provenance", formatVersion: 1, actor: principal, subject: principal,
          source: { kind: "route", routeKey: "r" }, target: { scope, scopeId: encodeExecutionScopeId(scope) }, grantId: "g", purpose: "p", reason: "t",
          delegationChain: [], policy: { policyKey: "p", policyVersion: 1, policyDigest: "d", evaluatedAt: "2026-01-01T00:00:00.000Z", authorizationModel: "snapshot" }, issuedAt: "2026-01-01T00:00:00.000Z", correlationId: "c",
        },
      },
      causation: { kind: "operation", operationId: "o" }, basis: { kind: "grant" }, definitionVersion: 1,
    })
    return resolveRunAuthority({ stored: decodeDurableExecutionAuthority(encodeDurableExecutionAuthority(issued)), recordScope: scope, runDefinitionVersion: 1 })
  }
  const work = { kind: "job", id: "j", type: "t", version: 1 } as const
  const revalidator = (live: boolean) => ({ revalidate: async () => false, verifyApiKey: async () => live })

  it("are accepted only after the key was verified, and only as the same objects", async () => {
    const context = run()
    expect(() => assertIssuedApiKeyIdentity(context.identity)).toThrow("not issued")
    await expect(revalidateStoredExecutionAuthority(context, work, revalidator(false))).rejects.toMatchObject({ code: "AUTHORITY_REVALIDATION_DENIED" })
    expect(() => assertIssuedApiKeyIdentity(context.identity)).toThrow("not issued")
    await revalidateStoredExecutionAuthority(context, work, revalidator(true))
    expect(() => assertIssuedApiKeyIdentity(context.identity)).not.toThrow()
    const copy = { ...context.identity.actor }
    expect(() => assertIssuedApiKeyIdentity({ actor: copy, subject: copy })).toThrow("not issued")
    expect(() => assertIssuedApiKeyIdentity(JSON.parse(JSON.stringify(context.identity)))).toThrow("not issued")
  })
})
