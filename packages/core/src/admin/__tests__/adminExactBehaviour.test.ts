import { describe, expect, it } from "vitest"
import { ConfigurationError, ConflictError, ForbiddenError, NotFoundError, TimeoutError, ValidationError, encodeExecutionScopeId } from "../../domain"
import { OperationCommittedEffectError } from "../../operation/atomicBatchOperationPipeline"
import { validateJobList } from "../../execution/jobAdmin"
import { validateWorkflowList } from "../../workflow/workflowAdmin"
import { validateOutboxList } from "../../events/durability/outboxAdmin"
import { validateAdminPage } from "../../domain/adminPaging"
import { MAX_ADMIN_TIMEOUT_MS, createAdminRunner, defineOperationsConfig, jobView, outboxView, parseAdminAction, workflowView, type AdminChangeResult, type AdminPage, type AdminPruneResult, type OperationsConfig } from ".."
import { bound, delivery, harness as baseHarness, job, patched, portsOf, T0, workflow } from "./adminFixtures"

/** The fixture ports are `vi.fn` mocks behind their port types; these tests inspect the calls. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const harness = (options?: Parameters<typeof baseHarness>[0]): any => baseHarness(options)

const tenant = { kind: "tenant", tenantId: "t1" } as const
const run = (h: any, action: Record<string, unknown>, options?: Parameters<ReturnType<typeof createAdminRunner>["run"]>[1]) => createAdminRunner(h.config).run(action, options)
const base = () => harness().config as Required<OperationsConfig>
const withConfig = (overrides: Record<string, unknown>) => ({ ...base(), ...overrides }) as unknown as OperationsConfig
const confirm = { confirm: true }
const DAY = 86_400_000
const platformId = encodeExecutionScopeId({ kind: "platform", platformKey: "default" })
const lastArgs = (mock: { mock: { calls: unknown[][] } }, count: number): unknown[] => mock.mock.calls[mock.mock.calls.length - 1]!.slice(0, count)
const lastCall = (mock: { mock: { calls: unknown[][] } }): any => { const { io: _io, ...rest } = mock.mock.calls[mock.mock.calls.length - 1]![0] as { io?: unknown }; return rest }

describe("defineOperationsConfig refusals carry their exact reason", () => {
  const cases: [string, unknown, string][] = [
    ["a non-object", null, "An operations config must be an object"],
    ["a primitive", 3, "An operations config must be an object"],
    ["no environment", withConfig({ environment: undefined }), "Operations config requires the application's operation environment (createOperationContext)"],
    ["a null environment", withConfig({ environment: null }), "Operations config requires the application's operation environment (createOperationContext)"],
    ["an environment without persistence", withConfig({ environment: { services: {} } }), "Operations config requires the application's operation environment (createOperationContext)"],
    ["an environment without services", withConfig({ environment: { persistence: {} } }), "Operations config requires the application's operation environment (createOperationContext)"],
    ["an environment with a request", withConfig({ environment: { ...base().environment, request: {} } }), "The operations environment must not carry a request: the operator is resolved for each action"],
    ["no operator", withConfig({ operator: undefined }), "Operations config requires an operator resolver"],
    ["no authorizer", withConfig({ authorize: undefined }), "Operations config requires an authorizer: the CLI never decides authority itself"],
    ["a zero timeout", withConfig({ defaultTimeoutMs: 0 }), `defaultTimeoutMs must be an integer from 1 to ${MAX_ADMIN_TIMEOUT_MS}`],
    ["a fractional timeout", withConfig({ defaultTimeoutMs: 1.5 }), `defaultTimeoutMs must be an integer from 1 to ${MAX_ADMIN_TIMEOUT_MS}`],
    ["an excessive timeout", withConfig({ defaultTimeoutMs: MAX_ADMIN_TIMEOUT_MS + 1 }), `defaultTimeoutMs must be an integer from 1 to ${MAX_ADMIN_TIMEOUT_MS}`],
  ]
  for (const [name, input, message] of cases) {
    it(`refuses ${name}`, () => {
      expect(() => defineOperationsConfig(input as never)).toThrow(ConfigurationError)
      expect(() => defineOperationsConfig(input as never)).toThrow(message)
    })
  }

  it("accepts the timeout bounds themselves and freezes a copy", () => {
    expect(defineOperationsConfig(withConfig({ defaultTimeoutMs: 1 })).defaultTimeoutMs).toBe(1)
    const edge = defineOperationsConfig(withConfig({ defaultTimeoutMs: MAX_ADMIN_TIMEOUT_MS }))
    expect(edge.defaultTimeoutMs).toBe(MAX_ADMIN_TIMEOUT_MS)
    expect(Object.isFrozen(edge)).toBe(true)
  })

  it("accepts a config with only the required retention-free ports", () => {
    const minimal = withConfig({
      jobs: bound({ store: portsOf(base().jobs!).store, admin: portsOf(base().jobs!).admin }),
      workflows: bound({ store: portsOf(base().workflows!).store, admin: portsOf(base().workflows!).admin }),
      outbox: bound({ store: portsOf(base().outbox!).store, admin: portsOf(base().outbox!).admin }),
    })
    expect(() => defineOperationsConfig(minimal)).not.toThrow()
  })
})

describe("the ports a binding returns are checked on every bind, with their exact reason", () => {
  const cases: [string, "jobs" | "workflows" | "outbox", string, unknown, string][] = [
    ["a non-object port group member", "jobs", "store", 1, "jobs.store must be an object"],
    ["a null port", "jobs", "admin", null, "jobs.admin must be an object"],
    ["a job store without cancel", "jobs", "store", { getById: () => null }, "jobs.store.cancel must be a function"],
    ["a job admin without requeue", "jobs", "admin", { list: () => null }, "jobs.admin.requeue must be a function"],
    ["a job retention without prune", "jobs", "retention", {}, "jobs.retention.prune must be a function"],
    ["a job progress retention without prune", "jobs", "progressRetention", {}, "jobs.progressRetention.prune must be a function"],
    ["a workflow store without cancel", "workflows", "store", { get: () => null }, "workflows.store.cancel must be a function"],
    ["a workflow admin without reopenCompensation", "workflows", "admin", { list: () => null }, "workflows.admin.reopenCompensation must be a function"],
    ["a signal retention without prune", "workflows", "signalRetention", {}, "workflows.signalRetention.prune must be a function"],
    ["an outbox store without get", "outbox", "store", {}, "outbox.store.get must be a function"],
    ["an outbox admin without requeue", "outbox", "admin", { list: () => null }, "outbox.admin.requeue must be a function"],
    ["an outbox retention without prune", "outbox", "retention", {}, "outbox.retention.prune must be a function"],
    ["an outbox table retention without prune", "outbox", "tableRetention", {}, "outbox.tableRetention.prune must be a function"],
  ]
  const read = { jobs: "jobs.list", workflows: "workflows.list", outbox: "outbox.list" } as const
  for (const [name, group, key, value, message] of cases) {
    it(`refuses ${name}`, async () => {
      const h = harness()
      const config = { ...h.config, [group]: patched(h.config[group] as never, { [key]: value }) } as OperationsConfig
      await expect(createAdminRunner(defineOperationsConfig(config)).run({ action: read[group] })).rejects.toThrow(ConfigurationError)
      await expect(createAdminRunner(defineOperationsConfig(config)).run({ action: read[group] })).rejects.toThrow(message)
    })
  }

  it("requires a binding with a bind function and an explicit joinsOperationTransaction flag", () => {
    const text = "must be an AdminPortsBinding: { joinsOperationTransaction: boolean, bind(persistence) }"
    for (const group of ["jobs", "workflows", "outbox"]) {
      expect(() => defineOperationsConfig(withConfig({ [group]: {} }))).toThrow(`${group} ${text}`)
      expect(() => defineOperationsConfig(withConfig({ [group]: null }))).toThrow(`${group} ${text}`)
      expect(() => defineOperationsConfig(withConfig({ [group]: { bind: () => ({}) } }))).toThrow(`${group} ${text}`)
      expect(() => defineOperationsConfig(withConfig({ [group]: { joinsOperationTransaction: true } }))).toThrow(`${group} ${text}`)
      expect(() => defineOperationsConfig(withConfig({ [group]: { joinsOperationTransaction: "yes", bind: () => ({}) } }))).toThrow(`${group} ${text}`)
    }
  })
})

describe("parseAdminAction exact refusals and boundaries", () => {
  const message = (input: unknown): string => { try { parseAdminAction(input) } catch (error) { return (error as Error).message } return "" }

  it("states why an action is refused", () => {
    expect(message(null)).toBe("An admin action must be an object")
    expect(message([])).toBe("An admin action must be an object")
    expect(message({ action: "jobs.nope" })).toMatch(/^action must be one of jobs\.list, /)
    expect(message({ action: "constructor" })).toMatch(/^action must be one of /)
    expect(message({ action: "jobs.list", bogus: 1 })).toBe('jobs.list does not accept "bogus"')
    expect(message({ action: "jobs.get" })).toBe('jobs.get requires "jobId"')
    expect(message({ action: "jobs.retry", jobId: "j" })).toBe("jobs.retry changes or deletes data and needs explicit confirmation (confirm: true; CLI: --yes)")
  })

  it("bounds text values at their maximum and refuses control characters", () => {
    const text = "must be a non-empty string of at most 512 characters without control characters"
    expect(() => parseAdminAction({ action: "jobs.get", jobId: "j".repeat(512) })).not.toThrow()
    expect(message({ action: "jobs.get", jobId: "j".repeat(513) })).toBe(`jobId ${text}`)
    expect(message({ action: "jobs.get", jobId: "" })).toBe(`jobId ${text}`)
    expect(message({ action: "jobs.get", jobId: "a\u0000b" })).toBe(`jobId ${text}`)
    expect(message({ action: "jobs.get", jobId: "a\u007fb" })).toBe(`jobId ${text}`)
    expect(message({ action: "jobs.get", jobId: 3 })).toBe(`jobId ${text}`)
    expect(message({ action: "jobs.list", jobType: "x".repeat(513) })).toBe(`jobType ${text}`)
    expect(message({ action: "workflows.get", instanceId: "x".repeat(513) })).toBe(`instanceId ${text}`)
    expect(message({ action: "outbox.get", messageId: "m".repeat(513), scopeId: platformId })).toBe(`messageId ${text}`)
    expect(message({ action: "outbox.get", messageId: "m", scopeId: "s".repeat(513) })).toBe(`scopeId ${text}`)
    expect(() => parseAdminAction({ action: "outbox.get", messageId: "m", scopeId: "s".repeat(512) })).not.toThrow()
    expect(() => parseAdminAction({ action: "jobs.cancel", jobId: "j", reason: "r".repeat(1024), ...confirm })).not.toThrow()
    expect(message({ action: "jobs.cancel", jobId: "j", reason: "r".repeat(1025), ...confirm })).toBe("reason must be a non-empty string of at most 1024 characters without control characters")
  })

  it("bounds integers inclusively and names the range", () => {
    expect(() => parseAdminAction({ action: "jobs.prune", olderThanMs: 1, ...confirm })).not.toThrow()
    expect(() => parseAdminAction({ action: "jobs.prune", olderThanMs: Number.MAX_SAFE_INTEGER, ...confirm })).not.toThrow()
    expect(message({ action: "jobs.prune", olderThanMs: 0, ...confirm })).toBe(`olderThanMs must be an integer from 1 to ${Number.MAX_SAFE_INTEGER}`)
    expect(message({ action: "jobs.prune", olderThanMs: 1.5, ...confirm })).toBe(`olderThanMs must be an integer from 1 to ${Number.MAX_SAFE_INTEGER}`)
    expect(message({ action: "jobs.prune", olderThanMs: "1", ...confirm })).toBe(`olderThanMs must be an integer from 1 to ${Number.MAX_SAFE_INTEGER}`)
    expect(message({ action: "outbox.prune", publishedTtlMs: 0, ...confirm })).toBe(`publishedTtlMs must be an integer from 1 to ${Number.MAX_SAFE_INTEGER}`)
    expect(() => parseAdminAction({ action: "jobs.prune-progress", limit: 1, maxBatches: 1, ...confirm })).not.toThrow()
    expect(() => parseAdminAction({ action: "jobs.prune-progress", limit: 10_000, maxBatches: 10_000, ...confirm })).not.toThrow()
    expect(message({ action: "jobs.prune-progress", limit: 0, ...confirm })).toBe("limit must be an integer from 1 to 10000")
    expect(message({ action: "jobs.prune-progress", limit: 10_001, ...confirm })).toBe("limit must be an integer from 1 to 10000")
    expect(message({ action: "jobs.prune-progress", maxBatches: 0, ...confirm })).toBe("maxBatches must be an integer from 1 to 10000")
    expect(message({ action: "jobs.prune-progress", maxBatches: 10_001, ...confirm })).toBe("maxBatches must be an integer from 1 to 10000")
  })

  it("applies the listing limit and cursor rules to list actions only", () => {
    expect(() => parseAdminAction({ action: "jobs.list", limit: 200 })).not.toThrow()
    expect(message({ action: "jobs.list", limit: 201 })).toBe("List limit must be an integer from 1 to 200")
    expect(message({ action: "jobs.list", limit: 0 })).toBe("List limit must be an integer from 1 to 200")
    expect(() => parseAdminAction({ action: "jobs.list", cursor: "c".repeat(512) })).not.toThrow()
    expect(message({ action: "jobs.list", cursor: "c".repeat(513) })).toMatch(/^List cursor must be a non-empty string/)
    expect(message({ action: "jobs.list", cursor: "" })).toMatch(/^List cursor must be/)
    // a prune's limit is a batch size, bounded by the prune ceiling, not the page ceiling
    expect(() => parseAdminAction({ action: "workflows.prune-signals", olderThanMs: 1, limit: 5000, ...confirm })).not.toThrow()
  })

  it("names the allowed values of an enumerated filter", () => {
    expect(message({ action: "jobs.list", status: "nope" })).toMatch(/^status must be one of pending, /)
    expect(message({ action: "workflows.list", status: "nope" })).toMatch(/^status must be one of /)
    expect(() => parseAdminAction({ action: "jobs.list", status: "pending" })).not.toThrow()
    expect(() => parseAdminAction({ action: "workflows.list", status: "waiting" })).not.toThrow()
    expect(message({ action: "outbox.list", state: "nope" })).toMatch(/^state must be one of /)
    expect(message({ action: "outbox.list", state: 4 })).toMatch(/^state must be one of /)
  })

  it("requires real booleans for flags", () => {
    for (const key of ["includePayload"]) expect(message({ action: "jobs.list", [key]: "yes" })).toBe(`${key} must be a boolean`)
    expect(message({ action: "workflows.list", includeVariables: 1 })).toBe("includeVariables must be a boolean")
    expect(message({ action: "jobs.cancel", jobId: "j", force: "x", ...confirm })).toBe("force must be a boolean")
    expect(() => parseAdminAction({ action: "jobs.cancel", jobId: "j", force: false, ...confirm })).not.toThrow()
  })

  it("validates scopes by action family", () => {
    const job = "scope must be { kind: \"tenant\", tenantId }, { kind: \"platform\" } or { kind: \"system\" }"
    expect(message({ action: "jobs.list", scope: "x" })).toBe("scope must be an object")
    expect(message({ action: "jobs.list", scope: [] })).toBe("scope must be an object")
    expect(message({ action: "jobs.list", scope: null })).toBe("scope must be an object")
    expect(message({ action: "jobs.list", scope: { kind: "tenant" } })).toBe(job)
    expect(message({ action: "jobs.list", scope: { kind: "tenant", tenantId: "" } })).toBe(job)
    expect(message({ action: "jobs.list", scope: { kind: "tenant", tenantId: "t", extra: 1 } })).toBe(job)
    expect(message({ action: "jobs.list", scope: { kind: "platform", extra: 1 } })).toBe(job)
    expect(message({ action: "jobs.list", scope: { kind: "application" } })).toBe(job)
    expect(parseAdminAction({ action: "jobs.list", scope: { kind: "system" } })).toEqual({ action: "jobs.list", scope: { kind: "system" } })
    expect(parseAdminAction({ action: "jobs.list", scope: { kind: "platform" } })).toEqual({ action: "jobs.list", scope: { kind: "platform" } })
    expect(message({ action: "workflows.list", scope: { kind: "bogus" } })).toBe("scope must be a valid execution scope")
    expect(parseAdminAction({ action: "workflows.list", scope: tenant })).toEqual({ action: "workflows.list", scope: tenant })
  })

  it("drops undefined fields and keeps everything else", () => {
    const parsed = parseAdminAction({ action: "jobs.list", status: undefined, limit: 5 })
    expect(parsed).toStrictEqual({ action: "jobs.list", limit: 5 })
    expect(Object.keys(parseAdminAction({ action: "jobs.cancel", jobId: "j", reason: undefined, ...confirm }))).toEqual(["action", "jobId", "confirm"])
  })
})

describe("list validators carry only the filters given", () => {
  it("jobs", () => {
    expect(validateJobList({})).toStrictEqual({ limit: 50 })
    expect(validateJobList({ status: "failed", jobType: "t", limit: 3, cursor: "c" })).toStrictEqual({ limit: 3, cursor: "c", status: "failed", jobType: "t" })
    expect(() => validateJobList({ status: "bogus" as never })).toThrow(/^Job status must be one of pending, /)
    expect(() => validateJobList({ jobType: "" })).toThrow("Job type filter must be a non-empty string")
    expect(() => validateJobList({ jobType: 3 as never })).toThrow("Job type filter must be a non-empty string")
  })
  it("workflows", () => {
    expect(validateWorkflowList({})).toStrictEqual({ limit: 50 })
    const full = validateWorkflowList({ status: "waiting", workflowType: "o", scope: tenant, limit: 2, cursor: "c" })
    expect(full).toMatchObject({ limit: 2, cursor: "c", status: "waiting", workflowType: "o" })
    expect(full.scope).toBeDefined()
    expect(() => validateWorkflowList({ status: "bogus" as never })).toThrow(/^Workflow status must be one of /)
    expect(() => validateWorkflowList({ workflowType: "" })).toThrow("Workflow type filter must be a non-empty string")
    expect(validateWorkflowList({ workflowVersion: 3 })).toStrictEqual({ limit: 50, workflowVersion: 3 })
    for (const workflowVersion of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, Number.MAX_SAFE_INTEGER + 1, "2", null, true]) {
      expect(() => validateWorkflowList({ workflowVersion: workflowVersion as never }), String(workflowVersion)).toThrow(/^Workflow version filter must be a positive integer\. Fix: pass the definition version number/)
    }
    expect(() => validateWorkflowList({ scope: { kind: "bogus" } as never })).toThrow("Workflow scope filter is not a valid execution scope")
  })
  it("outbox", () => {
    expect(validateOutboxList({})).toStrictEqual({ limit: 50 })
    expect(validateOutboxList({ state: "pending", scopeId: platformId, limit: 4, cursor: "c" })).toStrictEqual({ limit: 4, cursor: "c", state: "pending", scopeId: platformId })
    expect(() => validateOutboxList({ state: "bogus" as never })).toThrow(/^Outbox delivery state must be one of /)
    expect(() => validateOutboxList({ scopeId: "" as never })).toThrow("Outbox scope filter must be a non-empty scope id")
    expect(() => validateOutboxList({ scopeId: 3 as never })).toThrow("Outbox scope filter must be a non-empty scope id")
  })
  it("paging", () => {
    expect(validateAdminPage({ limit: 1 })).toStrictEqual({ limit: 1 })
    expect(validateAdminPage({ limit: 200, cursor: "c".repeat(512) })).toMatchObject({ limit: 200 })
    expect(() => validateAdminPage({ limit: 0 })).toThrow("List limit must be an integer from 1 to 200")
    expect(() => validateAdminPage({ limit: 2.5 })).toThrow("List limit must be an integer from 1 to 200")
    expect(() => validateAdminPage({ cursor: "a\u0001" })).toThrow("List cursor must be a non-empty string without control characters, as returned by a previous page")
    expect(() => validateAdminPage({ cursor: "c".repeat(513) })).toThrow(ConfigurationError)
  })
})

describe("views", () => {
  it("maps every job field and flags stored authority without exposing it", () => {
    const view = jobView(job("j", { authority: {} as never, priority: 4, maxAttempts: 7, currentAttempt: 2, nextAttemptAt: T0, leaseOwner: "w", leaseExpiresAt: T0, startedAt: T0, completedAt: T0, correlationId: "c", partitionKey: "p", idempotencyKey: "i", lastError: "boom", tenantId: "t1", scope: "tenant" }))
    expect(view).toStrictEqual({
      id: "j", jobType: "email.send", jobVersion: 1, status: "pending", scope: "tenant", tenantId: "t1", priority: 4, attempts: 2, maxAttempts: 7,
      runAt: T0.toISOString(), nextAttemptAt: T0.toISOString(), leaseOwner: "w", leaseExpiresAt: T0.toISOString(), idempotencyKey: "i", correlationId: "c", partitionKey: "p",
      lastError: "boom", hasAuthority: true, createdAt: T0.toISOString(), startedAt: T0.toISOString(), completedAt: T0.toISOString(),
    })
    expect(jobView(job("j"))).toMatchObject({ maxAttempts: null, nextAttemptAt: null, leaseExpiresAt: null, startedAt: null, completedAt: null, hasAuthority: false })
    expect(jobView(job("j", { authority: null as never })).hasAuthority).toBe(false)
    expect(jobView(job("j"), { includePayload: false })).not.toHaveProperty("payload")
    expect(jobView(job("j"), { includePayload: true })).toHaveProperty("payload", "{\"to\":\"a\"}")
  })

  it("maps every workflow field", () => {
    const failure = { code: "X", message: "m", step: "s", phase: "step", attempt: 2, at: T0 } as never
    const view = workflowView(workflow("w", { failure, compensationStack: ["a", "b"] as never, waitingSignal: "sig", wakeAt: T0, outcome: "ok" as never, leaseOwner: "o", leaseExpiresAt: T0, authority: {} as never, stepAttempt: 3, revision: 9 }))
    expect(view).toStrictEqual({
      id: "w", workflowType: "order", workflowVersion: 1, scope: tenant, status: "waiting", currentStep: "pay", stepAttempt: 3, compensationStack: ["a", "b"],
      waitingSignal: "sig", wakeAt: T0.toISOString(), outcome: "ok", revision: 9,
      failure: { code: "X", message: "m", step: "s", phase: "step", attempt: 2, at: T0.toISOString() },
      leaseOwner: "o", leaseExpiresAt: T0.toISOString(), hasAuthority: true, createdAt: T0.toISOString(), updatedAt: T0.toISOString(),
      parentId: null, childKey: null, depth: 0,
    })
    const child = workflowView(workflow("w", { parentId: "p", childKey: "k", depth: 2 }), { children: [workflow("g", { childKey: "g1", status: "failed" as never, outcome: "failed" as never })] })
    expect(child).toMatchObject({ parentId: "p", childKey: "k", depth: 2, children: [{ id: "g", key: "g1", status: "failed", outcome: "failed" }] })
    expect(workflowView(workflow("w"))).not.toHaveProperty("children")
    const plain = workflowView(workflow("w"))
    expect(plain).toMatchObject({ failure: null, wakeAt: null, leaseExpiresAt: null, hasAuthority: false })
    expect(plain).not.toHaveProperty("variables")
    expect(workflowView(workflow("w"), { includeVariables: false })).not.toHaveProperty("variables")
    expect(workflowView(workflow("w"), { includeVariables: true })).toHaveProperty("variables", { amount: 1 })
  })

  it("maps every outbox field", () => {
    const record = delivery("m", { kind: "platform", platformKey: "default" }, { claim: { owner: "o", leaseExpiresAt: "2030-01-01T01:00:00.000Z" } as never, nextAttemptAt: "n", publishedAt: "p" } as never)
    expect(outboxView(record)).toStrictEqual({
      messageId: "m", scopeId: platformId, eventType: "order.placed", payloadVersion: 1, occurredAt: T0.toISOString(), idempotencyKey: "key-m", state: "dead_lettered", attempt: 5,
      claimOwner: "o", claimLeaseExpiresAt: "2030-01-01T01:00:00.000Z", nextAttemptAt: "n", publishedAt: "p", lastFailure: { code: "PUBLISH_FAILED", occurredAt: T0.toISOString() },
    })
    const bare = outboxView(delivery("m", { kind: "platform", platformKey: "default" }, { lastFailure: undefined } as never))
    expect(bare).toMatchObject({ claimOwner: null, claimLeaseExpiresAt: null, nextAttemptAt: null, publishedAt: null, lastFailure: null })
    expect(bare).not.toHaveProperty("payload")
    expect(outboxView(delivery("m", { kind: "platform", platformKey: "default" }), { includePayload: false })).not.toHaveProperty("payload")
    expect(outboxView(delivery("m", { kind: "platform", platformKey: "default" }), { includePayload: true })).toHaveProperty("payload", { n: 1 })
  })
})

describe("the arguments the runner hands each port", () => {
  it("jobs.list passes only the given filters and the paging", async () => {
    const h = harness()
    await run(h, { action: "jobs.list" })
    expect(lastCall(h.jobs.admin.list)).toStrictEqual({ requester: { scope: "platform", actorId: "operator-1" }, limit: 50 })
    await run(h, { action: "jobs.list", status: "failed", jobType: "t", limit: 7, cursor: "c" })
    expect(lastCall(h.jobs.admin.list)).toStrictEqual({ requester: { scope: "platform", actorId: "operator-1" }, limit: 7, status: "failed", jobType: "t", cursor: "c" })
    const page = await run(h, { action: "jobs.list", limit: 7 }) as AdminPage<unknown>
    expect(page.pageInfo).toStrictEqual({ nextCursor: null, limit: 7 })
  })

  it("resolves the job requester from the operator's own scope", async () => {
    const system = harness({ scope: { kind: "system", systemKey: "sys" } })
    await run(system, { action: "jobs.list" })
    expect(lastCall(system.jobs.admin.list)).toMatchObject({ requester: { scope: "system" } })
    expect((lastCall(system.jobs.admin.list) as { requester: object }).requester).toStrictEqual({ scope: "system" })
    await run(system, { action: "jobs.list", scope: { kind: "platform" } })
    expect((lastCall(system.jobs.admin.list) as { requester: object }).requester).toStrictEqual({ scope: "platform", actorId: "operator-1" })
    await run(system, { action: "jobs.list", scope: { kind: "system" } })
    expect((lastCall(system.jobs.admin.list) as { requester: object }).requester).toStrictEqual({ scope: "system" })
    const platform = harness()
    await run(platform, { action: "jobs.list", scope: { kind: "system" } })
    expect((lastCall(platform.jobs.admin.list) as { requester: object }).requester).toStrictEqual({ scope: "system" })
    const own = harness({ scope: tenant })
    await run(own, { action: "jobs.list" })
    expect((lastCall(own.jobs.admin.list) as { requester: object }).requester).toStrictEqual({ scope: "tenant", tenantId: "t1", actorId: "operator-1" })
    await run(own, { action: "jobs.list", scope: { kind: "tenant", tenantId: "t1" } })
    expect(own.jobs.admin.list).toHaveBeenCalledTimes(2)
  })

  it("states why an application-scoped or tenant operator is refused", async () => {
    const app = harness({ scope: { kind: "application", applicationKey: "app" } })
    await expect(run(app, { action: "jobs.get", jobId: "j" })).rejects.toThrow("scope is required for an operator whose own scope is an application")
    const own = harness({ scope: tenant })
    await expect(run(own, { action: "jobs.get", jobId: "j", scope: { kind: "tenant", tenantId: "t2" } })).rejects.toThrow("A tenant operator may administer its own tenant's jobs only")
    await expect(run(own, { action: "jobs.get", jobId: "j", scope: { kind: "platform" } })).rejects.toThrow("A tenant operator may administer its own tenant's jobs only")
    await expect(run(own, { action: "jobs.get", jobId: "j", scope: { kind: "system" } })).rejects.toThrow("A tenant operator may administer its own tenant's jobs only")
  })

  it("jobs.get honours includePayload and reports a miss exactly", async () => {
    const h = harness({ jobSeed: [job("j1")] })
    await expect(run(h, { action: "jobs.get", jobId: "zz" })).rejects.toThrow("Job not found")
    expect(lastCall(h.jobs.store.getById)).toStrictEqual({ id: "zz", requester: { scope: "platform", actorId: "operator-1" } })
    await expect(run(h, { action: "jobs.get", jobId: "j1", includePayload: false })).resolves.not.toHaveProperty("payload")
  })

  it("jobs.retry reports the stored reason and status of a refusal", async () => {
    const h = harness({ jobSeed: [job("j1", { status: "succeeded" })] })
    await expect(run(h, { action: "jobs.retry", jobId: "zz", ...confirm })).rejects.toThrow("Job not found")
    const refused = await run(h, { action: "jobs.retry", jobId: "j1", ...confirm }) as AdminChangeResult
    expect(refused).toStrictEqual({ applied: false, reason: "INVALID_STATE", status: "succeeded" })
    h.jobs.admin.requeue.mockResolvedValueOnce({ applied: false, reason: "LEASE_LOST" } as never)
    expect(await run(h, { action: "jobs.retry", jobId: "j1", ...confirm })).toStrictEqual({ applied: false, reason: "LEASE_LOST", status: "succeeded" })
    expect(lastCall(h.jobs.admin.requeue)).toStrictEqual({ jobId: "j1", requester: { scope: "platform", actorId: "operator-1" } })
    expect(h.audits).toHaveLength(2)
    expect(h.audits[1]!.newValue).toEqual({ applied: false, reason: "LEASE_LOST", status: "succeeded" })
  })

  it("jobs.cancel fences on a live lease, and exactly at its expiry the lease is no longer live", async () => {
    const live = harness({ jobSeed: [job("j1", { status: "running", leaseOwner: "w1", leaseExpiresAt: new Date(T0.getTime() + 1) })] })
    await expect(run(live, { action: "jobs.cancel", jobId: "j1", ...confirm })).rejects.toThrow(`Job is held by worker "w1" until ${new Date(T0.getTime() + 1).toISOString()}; cancelling fences that worker out. Pass force to cancel anyway.`)
    await expect(run(live, { action: "jobs.cancel", jobId: "j1", force: false, ...confirm })).rejects.toBeInstanceOf(ConflictError)
    expect(live.jobs.store.cancel).not.toHaveBeenCalled()
    expect(await run(live, { action: "jobs.cancel", jobId: "j1", force: true, reason: "why", ...confirm })).toStrictEqual({ applied: true })
    expect(lastCall(live.jobs.store.cancel)).toStrictEqual({ jobId: "j1", requester: { scope: "platform", actorId: "operator-1" }, reason: "why" })
    const expiring = harness({ jobSeed: [job("j1", { status: "running", leaseOwner: "w1", leaseExpiresAt: T0 })] })
    expect(await run(expiring, { action: "jobs.cancel", jobId: "j1", ...confirm })).toStrictEqual({ applied: true })
    expect(lastCall(expiring.jobs.store.cancel)).toStrictEqual({ jobId: "j1", requester: { scope: "platform", actorId: "operator-1" } })
  })

  it("jobs.cancel ignores a lease with no owner or no expiry", async () => {
    const noOwner = harness({ jobSeed: [job("j1", { status: "running", leaseOwner: null, leaseExpiresAt: new Date(T0.getTime() + 5000) })] })
    expect(await run(noOwner, { action: "jobs.cancel", jobId: "j1", ...confirm })).toStrictEqual({ applied: true })
    const noExpiry = harness({ jobSeed: [job("j1", { status: "running", leaseOwner: "w", leaseExpiresAt: null })] })
    expect(await run(noExpiry, { action: "jobs.cancel", jobId: "j1", ...confirm })).toStrictEqual({ applied: true })
  })

  it("jobs.cancel reports a miss and a refusal exactly", async () => {
    const h = harness({ jobSeed: [job("j1", { status: "cancelled" })] })
    await expect(run(h, { action: "jobs.cancel", jobId: "zz", ...confirm })).rejects.toThrow("Job not found")
    expect(await run(h, { action: "jobs.cancel", jobId: "j1", ...confirm })).toStrictEqual({ applied: false, reason: "INVALID_STATE", status: "cancelled" })
    h.jobs.store.cancel.mockResolvedValueOnce({ applied: false, reason: "LEASE_LOST" } as never)
    expect(await run(h, { action: "jobs.cancel", jobId: "j1", ...confirm })).toStrictEqual({ applied: false, reason: "LEASE_LOST", status: "cancelled" })
  })

  it("workflows.list passes the tenant operator's own scope and only given filters", async () => {
    const h = harness({ scope: tenant })
    await run(h, { action: "workflows.list" })
    expect(lastCall(h.workflows.admin.list)).toStrictEqual({ limit: 50, scope: tenant })
    await run(h, { action: "workflows.list", scope: tenant, status: "waiting", workflowType: "order", limit: 3, cursor: "c" })
    expect(lastCall(h.workflows.admin.list)).toStrictEqual({ limit: 3, status: "waiting", workflowType: "order", scope: tenant, cursor: "c" })
    await run(h, { action: "workflows.list", scope: tenant, workflowVersion: 2 })
    expect(lastCall(h.workflows.admin.list)).toStrictEqual({ limit: 50, workflowVersion: 2, scope: tenant })
    await expect(run(h, { action: "workflows.list", scope: { kind: "tenant", tenantId: "t2" } })).rejects.toThrow("A tenant operator may list its own tenant's workflows only")
    const platform = harness()
    await run(platform, { action: "workflows.list" })
    expect(lastCall(platform.workflows.admin.list)).toStrictEqual({ limit: 50 })
    await run(platform, { action: "workflows.list", scope: tenant, includeVariables: true })
    expect(lastCall(platform.workflows.admin.list)).toStrictEqual({ limit: 50, scope: tenant })
    const page = await run(platform, { action: "workflows.list", limit: 4 }) as AdminPage<unknown>
    expect(page.pageInfo).toStrictEqual({ nextCursor: null, limit: 4 })
  })

  it("workflows.get and friends report a miss exactly and honour includeVariables", async () => {
    const h = harness({ scope: tenant, workflowSeed: [workflow("w1"), workflow("w2", { executionScope: { kind: "tenant", tenantId: "t2" } })] })
    await expect(run(h, { action: "workflows.get", instanceId: "zz" })).rejects.toThrow("Workflow not found")
    await expect(run(h, { action: "workflows.get", instanceId: "w2" })).rejects.toThrow("Workflow not found")
    await expect(run(h, { action: "workflows.retry", instanceId: "zz", ...confirm })).rejects.toThrow("Workflow not found")
    await expect(run(h, { action: "workflows.retry", instanceId: "w2", ...confirm })).rejects.toThrow("Workflow not found")
    await expect(run(h, { action: "workflows.cancel", instanceId: "zz", ...confirm })).rejects.toThrow("Workflow not found")
    await expect(run(h, { action: "workflows.cancel", instanceId: "w2", ...confirm })).rejects.toThrow("Workflow not found")
    await expect(run(h, { action: "workflows.get", instanceId: "w1", includeVariables: false })).resolves.not.toHaveProperty("variables")
    await expect(run(h, { action: "workflows.get", instanceId: "w1", includeVariables: true })).resolves.toHaveProperty("variables", { amount: 1 })
    expect(h.workflows.store.cancel).not.toHaveBeenCalled()
    expect(h.workflows.admin.reopenCompensation).not.toHaveBeenCalled()
    const platform = harness({ workflowSeed: [workflow("w2", { executionScope: { kind: "tenant", tenantId: "t2" } })] })
    await expect(run(platform, { action: "workflows.get", instanceId: "w2" })).resolves.toMatchObject({ id: "w2" })
  })

  it("workflows.retry and cancel report the status of a refusal and pass the clock", async () => {
    const h = harness({ workflowSeed: [workflow("w1", { status: "waiting" }), workflow("w2", { status: "compensation_failed", compensationStack: ["a"] as never })] })
    expect(await run(h, { action: "workflows.retry", instanceId: "w1", ...confirm })).toStrictEqual({ applied: false, reason: "INVALID_STATE", status: "waiting" })
    expect(lastArgs(h.workflows.admin.reopenCompensation, 2)).toStrictEqual(["w1", T0])
    expect(await run(h, { action: "workflows.retry", instanceId: "w2", ...confirm })).toStrictEqual({ applied: true })
    expect(await run(h, { action: "workflows.cancel", instanceId: "w1", ...confirm })).toStrictEqual({ applied: true })
    expect(lastArgs(h.workflows.store.cancel, 2)).toStrictEqual(["w1", T0])
    expect(await run(h, { action: "workflows.cancel", instanceId: "w1", ...confirm })).toStrictEqual({ applied: false, reason: "INVALID_STATE", status: "cancelled" })
  })

  it("outbox.list passes the tenant operator's own scope id and only given filters", async () => {
    const h = harness({ scope: tenant })
    const own = encodeExecutionScopeId(tenant)
    await run(h, { action: "outbox.list" })
    expect(lastCall(h.outbox.admin.list)).toStrictEqual({ limit: 50, scopeId: own })
    await run(h, { action: "outbox.list", scopeId: own, state: "pending", limit: 2, cursor: "c" })
    expect(lastCall(h.outbox.admin.list)).toStrictEqual({ limit: 2, state: "pending", scopeId: own, cursor: "c" })
    await expect(run(h, { action: "outbox.list", scopeId: platformId })).rejects.toThrow("A tenant operator may list its own tenant's outbox deliveries only")
    const platform = harness()
    await run(platform, { action: "outbox.list" })
    expect(lastCall(platform.outbox.admin.list)).toStrictEqual({ limit: 50 })
    await run(platform, { action: "outbox.list", scopeId: platformId, includePayload: true })
    expect(lastCall(platform.outbox.admin.list)).toStrictEqual({ limit: 50, scopeId: platformId })
    const page = await run(platform, { action: "outbox.list", limit: 6 }) as AdminPage<unknown>
    expect(page.pageInfo).toStrictEqual({ nextCursor: null, limit: 6 })
  })

  it("outbox.get and retry report a miss exactly and honour includePayload", async () => {
    const own = encodeExecutionScopeId(tenant)
    const h = harness({ scope: tenant, outboxSeed: [delivery("m1", tenant), delivery("m2", { kind: "platform", platformKey: "default" })] })
    await expect(run(h, { action: "outbox.get", messageId: "zz", scopeId: own })).rejects.toThrow("Outbox delivery not found")
    await expect(run(h, { action: "outbox.get", messageId: "m2", scopeId: platformId })).rejects.toThrow("Outbox delivery not found")
    await expect(run(h, { action: "outbox.retry", messageId: "zz", scopeId: own, ...confirm })).rejects.toThrow("Outbox delivery not found")
    await expect(run(h, { action: "outbox.retry", messageId: "m2", scopeId: platformId, ...confirm })).rejects.toThrow("Outbox delivery not found")
    expect(h.outbox.store.get).toHaveBeenCalledTimes(2)
    await expect(run(h, { action: "outbox.get", messageId: "m1", scopeId: own, includePayload: false })).resolves.not.toHaveProperty("payload")
    await expect(run(h, { action: "outbox.get", messageId: "m1", scopeId: own, includePayload: true })).resolves.toHaveProperty("payload", { n: 1 })
    expect(await run(h, { action: "outbox.retry", messageId: "m1", scopeId: own, ...confirm })).toStrictEqual({ applied: true })
    expect(lastArgs(h.outbox.admin.requeue, 1)).toStrictEqual([{ messageId: "m1", scopeId: own }])
    const platform = harness({ outboxSeed: [delivery("m2", tenant)] })
    await expect(run(platform, { action: "outbox.get", messageId: "m2", scopeId: encodeExecutionScopeId(tenant) })).resolves.toMatchObject({ messageId: "m2" })
  })

  it("outbox.retry reports a refused transition as not applied and rethrows anything else", async () => {
    const h = harness({ outboxSeed: [delivery("m1", { kind: "platform", platformKey: "default" }, { state: "pending" })] })
    expect(await run(h, { action: "outbox.retry", messageId: "m1", scopeId: platformId, ...confirm })).toStrictEqual({ applied: false, reason: "INVALID_STATE", status: "pending" })
    h.outbox.admin.requeue.mockRejectedValueOnce(new ConflictError("claimed") as never)
    expect(await run(h, { action: "outbox.retry", messageId: "m1", scopeId: platformId, ...confirm })).toStrictEqual({ applied: false, reason: "INVALID_STATE", status: "pending" })
    h.outbox.admin.requeue.mockRejectedValueOnce(new Error("driver down") as never)
    await expect(run(h, { action: "outbox.retry", messageId: "m1", scopeId: platformId, ...confirm })).rejects.toThrow("driver down")
  })
})

describe("prune arguments and results", () => {
  const prunes: [string, Record<string, unknown>, (h: ReturnType<typeof baseHarness>) => { prune: { mock: { calls: unknown[][] } } }, string][] = [
    ["jobs.prune", { olderThanMs: DAY }, (h) => h.jobs.retention as never, "jobs"],
    ["jobs.prune-progress", {}, (h) => h.jobs.progressRetention as never, "job-progress"],
    ["workflows.prune-signals", { olderThanMs: DAY }, (h) => h.workflows.signalRetention as never, "workflow-signals"],
    ["outbox.prune", { publishedTtlMs: 5000 }, (h) => h.outbox.retention as never, "outbox"],
    ["outbox.prune-table", { olderThanMs: 5000 }, (h) => h.outbox.tableRetention as never, "outbox-table"],
  ]
  for (const [name, args, port, target] of prunes) {
    it(`${name} runs its own port, names its target and reports the batches`, async () => {
      const h = harness()
      const result = await run(h, { action: name, ...args, limit: 25, maxBatches: 3, ...confirm }) as AdminPruneResult
      expect(result).toMatchObject({ target, deleted: 0, batches: 1, moreRemaining: false })
      expect(port(h).prune.mock.calls).toHaveLength(1)
      expect(h.audits).toHaveLength(1)
      expect(h.audits[0]!.action).toBe(`admin.${name}`)
      expect(h.audits[0]!.resourceId).toBe(`retention:${name}`)
    })
  }

  it("passes the windows and batch size down to each store", async () => {
    const h = harness()
    await run(h, { action: "jobs.prune", olderThanMs: DAY + 1, limit: 25, ...confirm })
    expect(JSON.stringify(h.jobs.retention.prune.mock.calls[0])).toContain("25")
    const seen: Record<string, unknown>[] = []
    const record = (name: string) => async (...args: unknown[]) => { seen.push({ name, args }); return { deleted: 0, undelivered: 0 } }
    const config = defineOperationsConfig({
      ...h.config,
      jobs: patched(h.config.jobs, { retention: { prune: record("jobs") } as never, progressRetention: { prune: record("progress") } as never }),
      workflows: patched(h.config.workflows, { signalRetention: { prune: record("signals") } as never }),
      outbox: patched(h.config.outbox, { retention: { prune: record("outbox") } as never, tableRetention: { prune: record("table") } as never }),
    })
    const runner = createAdminRunner(config)
    await runner.run({ action: "jobs.prune", olderThanMs: DAY + 1, limit: 25, ...confirm })
    await runner.run({ action: "jobs.prune-progress", limit: 26, ...confirm })
    await runner.run({ action: "workflows.prune-signals", olderThanMs: DAY + 2, limit: 27, ...confirm })
    await runner.run({ action: "outbox.prune", publishedTtlMs: 5002, limit: 28, ...confirm })
    await runner.run({ action: "outbox.prune-table", olderThanMs: 5003, limit: 29, ...confirm })
    const text = seen.map((entry) => `${entry.name}:${JSON.stringify(entry.args)}`).join("\n")
    for (const needle of ["jobs:", "progress:", "signals:", "outbox:", "table:", String(DAY + 1), String(DAY + 2), "5002", "5003", "25", "26", "27", "28", "29"]) expect(text).toContain(needle)
  })

  it("keeps prune options out of the call when not given", async () => {
    const h = harness()
    const seen: unknown[][] = []
    const config = defineOperationsConfig({ ...h.config, jobs: patched(h.config.jobs, { progressRetention: { prune: async (...args: unknown[]) => { seen.push(args); return { deleted: 0 } } } as never }) })
    await createAdminRunner(config).run({ action: "jobs.prune-progress", limit: 25, ...confirm })
    expect(seen).toHaveLength(1)
    expect(seen[0]![0]).toStrictEqual({ limit: 25 })
    await createAdminRunner(config).run({ action: "jobs.prune-progress", ...confirm })
    expect(Object.keys(seen[1]![0] as object)).toStrictEqual(["limit"])
  })

  it("audits and counts only a prune that deleted something, and stops at maxBatches", async () => {
    const h = harness()
    let calls = 0
    const config = defineOperationsConfig({ ...h.config, jobs: patched(h.config.jobs, { retention: { prune: async () => ({ deleted: ++calls < 100 ? 5 : 0 }) } as never }) })
    const result = await createAdminRunner(config).run({ action: "jobs.prune", olderThanMs: DAY + 1, limit: 5, maxBatches: 2, ...confirm }) as AdminPruneResult
    expect(result.deleted).toBe(10)
    expect(result.batches).toBe(2)
    expect(result.stoppedBy).toBeDefined()
    expect(result.moreRemaining).toBe(true)
    expect(result).not.toHaveProperty("undelivered")
    expect(result).not.toHaveProperty("error")
  })

  it("reports the undelivered count of a table prune and an error a prune ended with", async () => {
    const h = harness()
    const config = defineOperationsConfig({
      ...h.config,
      outbox: patched(h.config.outbox, { tableRetention: { prune: async () => ({ deleted: 0, undelivered: 4 }) } as never, retention: { prune: async () => { throw new Error("db gone") } } as never }),
    })
    const table = await createAdminRunner(config).run({ action: "outbox.prune-table", olderThanMs: 5000, ...confirm }) as AdminPruneResult
    expect(table.undelivered).toBe(4)
    const failed = await createAdminRunner(config).run({ action: "outbox.prune", publishedTtlMs: 5000, ...confirm }) as AdminPruneResult
    expect(failed.error).toBeDefined()
    expect(failed.deleted).toBe(0)
  })

  it("turns a refused retention window into a validation error naming the reason", async () => {
    const h = harness()
    await expect(run(h, { action: "jobs.prune", olderThanMs: 1, ...confirm })).rejects.toBeInstanceOf(ValidationError)
    const error = await run(h, { action: "jobs.prune", olderThanMs: 1, ...confirm }).catch((caught: unknown) => caught as Error)
    expect((error as Error).message.length).toBeGreaterThan(10)
  })
})

describe("missing ports are refused before anything runs, naming what is missing", () => {
  const cases: [string, Record<string, unknown>, string, string][] = [
    ["jobs.list", {}, "jobs", 'The operations config exposes no job ports, so jobs.list is unavailable. Fix: add the job ports to the operations config.'],
    ["jobs.get", { jobId: "j" }, "jobs", 'The operations config exposes no job ports, so jobs.get is unavailable. Fix: add the job ports to the operations config.'],
    ["workflows.get", { instanceId: "w" }, "workflows", 'The operations config exposes no workflow ports, so workflows.get is unavailable. Fix: add the workflow ports to the operations config.'],
    ["outbox.list", {}, "outbox", 'The operations config exposes no outbox ports, so outbox.list is unavailable. Fix: add the outbox ports to the operations config.'],
    ["jobs.prune", { olderThanMs: 5000, ...confirm }, "jobs", 'The operations config exposes no job ports, so jobs.prune is unavailable. Fix: add the job ports to the operations config.'],
    ["jobs.prune-progress", confirm, "jobs", 'The operations config exposes no job ports, so jobs.prune-progress is unavailable. Fix: add the job ports to the operations config.'],
    ["workflows.prune-signals", { olderThanMs: 5000, ...confirm }, "workflows", 'The operations config exposes no workflow ports, so workflows.prune-signals is unavailable. Fix: add the workflow ports to the operations config.'],
    ["outbox.prune", { publishedTtlMs: 5000, ...confirm }, "outbox", 'The operations config exposes no outbox ports, so outbox.prune is unavailable. Fix: add the outbox ports to the operations config.'],
    ["outbox.prune-table", { olderThanMs: 5000, ...confirm }, "outbox", 'The operations config exposes no outbox ports, so outbox.prune-table is unavailable. Fix: add the outbox ports to the operations config.'],
  ]
  for (const [name, args, group, message] of cases) {
    it(`${name} without ${group}`, async () => {
      const h = harness()
      const config = { ...h.config, [group]: undefined } as unknown as OperationsConfig
      await expect(createAdminRunner(config).run({ action: name, ...args })).rejects.toThrow(message)
      await expect(createAdminRunner(config).run({ action: name, ...args })).rejects.toBeInstanceOf(ConfigurationError)
    })
  }

  const retention: [string, Record<string, unknown>, string, string, string][] = [
    ["jobs.prune", { olderThanMs: DAY }, "jobs", "retention", "job retention port"],
    ["jobs.prune-progress", {}, "jobs", "progressRetention", "job progress retention port"],
    ["workflows.prune-signals", { olderThanMs: DAY }, "workflows", "signalRetention", "workflow signal retention port"],
    ["outbox.prune", { publishedTtlMs: 5000 }, "outbox", "retention", "outbox retention port"],
    ["outbox.prune-table", { olderThanMs: 5000 }, "outbox", "tableRetention", "outbox table retention port"],
  ]
  for (const [name, args, group, key, label] of retention) {
    it(`${name} without its ${label}`, async () => {
      const h = harness()
      const config = { ...h.config, [group]: patched((h.config as never as Record<string, never>)[group], { [key]: undefined }) } as unknown as OperationsConfig
      await expect(createAdminRunner(config).run({ action: name, ...args, ...confirm })).rejects.toThrow(`The operations config exposes no ${label}, so ${name} is unavailable. Fix: add the ${label} to the operations config.`)
    })
  }
})

describe("timeouts, aborts and committed effects", () => {
  it("states an out-of-range timeout and accepts the bounds", async () => {
    const h = harness()
    for (const timeoutMs of [0, 1.5, MAX_ADMIN_TIMEOUT_MS + 1]) await expect(run(h, { action: "jobs.list" }, { timeoutMs })).rejects.toThrow(`timeout must be an integer from 1 to ${MAX_ADMIN_TIMEOUT_MS} ms`)
    await expect(run(h, { action: "jobs.list" }, { timeoutMs: MAX_ADMIN_TIMEOUT_MS })).resolves.toBeDefined()
    await expect(run(h, { action: "jobs.list" }, { timeoutMs: 1 })).resolves.toBeDefined()
  })

  it("hands the operator resolver a request describing exactly the action", async () => {
    const h = harness()
    const controller = new AbortController()
    await run(h, { action: "jobs.get", jobId: "j" }, { signal: controller.signal, timeoutMs: 5000 }).catch(() => undefined)
    const request = h.operators[0]!
    expect(request.action).toBe("jobs.get")
    expect(request.operationKey).toBe("xonava.admin.jobs.get")
    expect(request.route).toStrictEqual({ routeKey: "xonava.admin.jobs.get", operationKey: "xonava.admin.jobs.get", definitionVersion: 1 })
    expect(request.signal).toBe(controller.signal)
    expect(request.deadline).toBe(new Date(T0.getTime() + 5000).toISOString())
    expect(request.requestId).not.toBe(request.correlationId)
  })

  it("uses the config's default timeout when none is given", async () => {
    const h = harness()
    const config = defineOperationsConfig({ ...h.config, defaultTimeoutMs: 7000 })
    const inner = harness()
    await createAdminRunner({ ...config, operator: (request) => { inner.operators.push(request); return h.config.operator(request) } }).run({ action: "jobs.list" })
    expect(inner.operators[0]!.deadline).toBe(new Date(T0.getTime() + 7000).toISOString())
    const fallback = harness()
    await run(fallback, { action: "jobs.list" })
    expect(fallback.operators[0]!.deadline).toBe(new Date(T0.getTime() + 60_000).toISOString())
  })

  it("refuses an aborted run before its I/O starts", async () => {
    const h = harness({ jobSeed: [job("j1", { status: "failed" })] })
    const controller = new AbortController()
    controller.abort()
    await expect(run(h, { action: "jobs.retry", jobId: "j1", ...confirm }, { signal: controller.signal })).rejects.toBeDefined()
    expect(h.jobs.admin.requeue).not.toHaveBeenCalled()
    expect(h.audits).toHaveLength(0)
  })

  it("rethrows a failure of a run that changed nothing as it is", async () => {
    const h = harness({ jobSeed: [job("j1", { status: "failed" })] })
    h.jobs.admin.requeue.mockRejectedValueOnce(new Error("driver down") as never)
    const error = await run(h, { action: "jobs.retry", jobId: "j1", ...confirm }).catch((caught: unknown) => caught)
    expect(error).not.toBeInstanceOf(OperationCommittedEffectError)
    expect((error as Error).message).toBe("driver down")
    expect(TimeoutError).toBeDefined()
    expect(ForbiddenError).toBeDefined()
    expect(NotFoundError).toBeDefined()
  })

  it("resolves a resource id and records the action's own fields without the confirmation flag", async () => {
    const h = harness({ jobSeed: [job("j1", { status: "failed" })], workflowSeed: [workflow("w1", { status: "compensation_failed", compensationStack: ["a"] as never })], outboxSeed: [delivery("m1", { kind: "platform", platformKey: "default" })] })
    await run(h, { action: "jobs.retry", jobId: "j1", ...confirm })
    await run(h, { action: "workflows.retry", instanceId: "w1", ...confirm })
    await run(h, { action: "outbox.retry", messageId: "m1", scopeId: platformId, ...confirm })
    expect(h.audits.map((audit: { action: string; resourceType: string; resourceId: string }) => [audit.action, audit.resourceType, audit.resourceId])).toStrictEqual([
      ["admin.jobs.retry", "job", "j1"], ["admin.workflows.retry", "workflow", "w1"], ["admin.outbox.retry", "outbox", "m1"],
    ])
    expect(h.audits[0]!.oldValue).toEqual({ jobId: "j1" })
    expect(h.audits[2]!.oldValue).toEqual({ messageId: "m1", scopeId: platformId })
    expect(h.audits[0]!.newValue).toEqual({ applied: true })
  })
})

describe("a denial is not audited, exactly as for every other operation of the core pipeline", () => {
  it("raises ForbiddenError before any port is bound or touched and writes no audit record", async () => {
    const denied = harness({ authorize: () => ({ allowed: false, reason: "policy says no" }), jobSeed: [job("j1", { status: "failed" })] })
    await expect(run(denied, { action: "jobs.retry", jobId: "j1", ...confirm })).rejects.toBeInstanceOf(ForbiddenError)
    await expect(run(denied, { action: "jobs.list" })).rejects.toThrow("policy says no")
    expect(denied.jobs.admin.requeue).not.toHaveBeenCalled()
    expect(denied.jobs.admin.list).not.toHaveBeenCalled()
    expect(denied.audits).toHaveLength(0)
  })
})
