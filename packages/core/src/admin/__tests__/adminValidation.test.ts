import { describe, expect, it } from "vitest"
import { ConfigurationError, ConflictError, ValidationError, encodeExecutionScopeId } from "../../domain"
import { DEFAULT_ADMIN_PAGE_LIMIT, MAX_ADMIN_CURSOR_LENGTH, MAX_ADMIN_PAGE_LIMIT, pageFromRows, validateAdminPage } from "../../domain/adminPaging"
import { JOB_STATUSES, REQUEUEABLE_JOB_STATUSES, validateJobList } from "../../execution/jobAdmin"
import { WORKFLOW_STATUSES, validateWorkflowList, workflowScopeMatch } from "../../workflow/workflowAdmin"
import { OUTBOX_DELIVERY_STATES, validateOutboxList } from "../../events/durability/outboxAdmin"
import { requeueOutboxDelivery } from "../../events/durability/delivery"
import { retryWorkflowCompensation } from "../../workflow/workflowStateMachine"
import { WorkflowStateError } from "../../workflow/workflowErrors"
import { ADMIN_ACTION_NAMES, DESTRUCTIVE_ADMIN_ACTIONS, defineOperationsConfig, isDestructiveAdminAction, jobView, outboxView, parseAdminAction, workflowView } from ".."
import { delivery, harness, job, T0, workflow } from "./adminFixtures"

const scopeId = encodeExecutionScopeId({ kind: "platform", platformKey: "default" })
const minimal: Record<string, Record<string, unknown>> = {
  "jobs.list": {}, "jobs.get": { jobId: "j" }, "jobs.retry": { jobId: "j" }, "jobs.cancel": { jobId: "j" }, "jobs.prune": { olderThanMs: 86_400_000 }, "jobs.prune-progress": {},
  "workflows.list": {}, "workflows.get": { instanceId: "w" }, "workflows.retry": { instanceId: "w" }, "workflows.cancel": { instanceId: "w" }, "workflows.migrate": { instanceId: "w", toVersion: 2 }, "workflows.prune-instances": { olderThanMs: 86_400_000 }, "temporal.prune": { olderThanMs: 86_400_000 }, "sequence.prune": { name: "invoice", keepPeriods: 2 }, "workflows.prune-signals": { olderThanMs: 86_400_000 },
  "outbox.list": {}, "outbox.get": { messageId: "m", scopeId }, "outbox.retry": { messageId: "m", scopeId }, "outbox.prune": { publishedTtlMs: 1 }, "outbox.prune-table": { olderThanMs: 1 },
  "schema.status": {}, "schema.apply": {},
}

describe("parseAdminAction workflows.migrate target", () => {
  it("accepts a positive safe integer and refuses everything else at the boundary", () => {
    expect(parseAdminAction({ action: "workflows.list", workflowVersion: 2 })).toMatchObject({ workflowVersion: 2 })
    for (const workflowVersion of [0, -1, 1.5, "2", null, true, Number.NaN, Number.MAX_SAFE_INTEGER + 1, [2], { n: 2 }]) {
      expect(() => parseAdminAction({ action: "workflows.list", workflowVersion }), String(workflowVersion)).toThrow(/^workflowVersion must be a positive integer\. Fix: /)
    }
    for (const action of ["workflows.get", "jobs.list", "workflows.migrate"]) expect(() => parseAdminAction({ action, instanceId: "w", toVersion: 2, workflowVersion: 2, confirm: true }), action).toThrow(ValidationError)
    expect(parseAdminAction({ action: "workflows.migrate", instanceId: "w", toVersion: 2, confirm: true })).toMatchObject({ toVersion: 2 })
    for (const toVersion of [0, -1, 1.5, "2", null, Number.NaN, Number.MAX_SAFE_INTEGER + 1, undefined]) {
      expect(() => parseAdminAction({ action: "workflows.migrate", instanceId: "w", toVersion, confirm: true }), String(toVersion)).toThrow(ValidationError)
    }
  })
})

describe("parseAdminAction", () => {
  it("knows every action and classifies exactly the state-changing ones as destructive", () => {
    expect([...ADMIN_ACTION_NAMES].sort()).toEqual(Object.keys(minimal).sort())
    expect([...DESTRUCTIVE_ADMIN_ACTIONS].sort()).toEqual(ADMIN_ACTION_NAMES.filter((name) => !/\.(list|get|status)$/.test(name)).sort())
    for (const name of ADMIN_ACTION_NAMES) expect(isDestructiveAdminAction(name)).toBe(DESTRUCTIVE_ADMIN_ACTIONS.includes(name))
  })

  it("accepts each action in its minimal form, confirmed where destructive", () => {
    for (const name of ADMIN_ACTION_NAMES) {
      const parsed = parseAdminAction({ action: name, ...minimal[name], ...(isDestructiveAdminAction(name) ? { confirm: true } : {}) })
      expect(parsed.action).toBe(name)
      expect(Object.isFrozen(parsed)).toBe(true)
    }
  })

  it("refuses every destructive action without confirm: true, and any non-true confirm", () => {
    for (const name of DESTRUCTIVE_ADMIN_ACTIONS) {
      expect(() => parseAdminAction({ action: name, ...minimal[name] }), name).toThrow(ValidationError)
      for (const confirm of [false, "true", 1, "yes", null]) expect(() => parseAdminAction({ action: name, ...minimal[name], confirm }), `${name} ${String(confirm)}`).toThrow(ValidationError)
    }
  })

  it("lets a read carry no confirm and ignores nothing: an unknown or misplaced field is refused", () => {
    expect(() => parseAdminAction({ action: "jobs.get", jobId: "j", confirm: true })).toThrow(ValidationError)
    expect(() => parseAdminAction({ action: "jobs.get", jobId: "j", extra: 1 })).toThrow(/does not accept "extra"/)
    expect(() => parseAdminAction({ action: "jobs.retry", jobId: "j", confirm: true, force: true })).toThrow(ValidationError)
    expect(() => parseAdminAction({ action: "jobs.list", includeVariables: true })).toThrow(ValidationError)
  })

  it("refuses a non-object, an unknown action, and prototype names", () => {
    for (const value of [null, undefined, "jobs.list", 1, [], { action: "nope" }, { action: "constructor" }, { action: "__proto__" }, {}, { action: 3 }]) expect(() => parseAdminAction(value)).toThrow(ValidationError)
  })

  it("requires the identifying fields", () => {
    for (const name of ADMIN_ACTION_NAMES) for (const key of Object.keys(minimal[name]!)) {
      const { [key]: _removed, ...rest } = minimal[name]!
      expect(() => parseAdminAction({ action: name, ...rest, confirm: true }), `${name} without ${key}`).toThrow(ValidationError)
    }
  })

  it("validates limits, cursors, statuses and scopes", () => {
    const bad: Record<string, unknown>[] = [
      { action: "jobs.list", limit: 0 }, { action: "jobs.list", limit: MAX_ADMIN_PAGE_LIMIT + 1 }, { action: "jobs.list", limit: 1.5 }, { action: "jobs.list", limit: "5" },
      { action: "jobs.list", cursor: "" }, { action: "jobs.list", cursor: "a\nb" }, { action: "jobs.list", cursor: "x".repeat(MAX_ADMIN_CURSOR_LENGTH + 1) },
      { action: "jobs.list", status: "done" }, { action: "jobs.list", status: "compensating" }, { action: "workflows.list", status: "dead_letter" }, { action: "outbox.list", state: "failed" },
      { action: "jobs.list", scope: { kind: "tenant" } }, { action: "jobs.list", scope: { kind: "tenant", tenantId: "" } }, { action: "jobs.list", scope: { kind: "platform", platformKey: "x" } }, { action: "jobs.list", scope: { kind: "application", applicationKey: "a" } }, { action: "jobs.list", scope: "tenant" },
      { action: "workflows.list", scope: { kind: "tenant" } }, { action: "workflows.list", scope: { kind: "unknown" } },
      { action: "jobs.get", jobId: "" }, { action: "jobs.get", jobId: "a\u0000b" }, { action: "jobs.get", jobId: "x".repeat(513) }, { action: "jobs.get", jobId: 5 },
      { action: "jobs.get", jobId: "j", includePayload: "yes" },
      { action: "jobs.prune", olderThanMs: 0, confirm: true }, { action: "jobs.prune", olderThanMs: 1.5, confirm: true }, { action: "jobs.prune", olderThanMs: 86_400_000, limit: 10_001, confirm: true }, { action: "jobs.prune", olderThanMs: 86_400_000, maxBatches: 0, confirm: true }, { action: "jobs.prune", olderThanMs: 86_400_000, maxBatches: 10_001, confirm: true },
      { action: "jobs.cancel", jobId: "j", reason: "x".repeat(1025), confirm: true }, { action: "jobs.cancel", jobId: "j", force: "1", confirm: true },
    ]
    for (const input of bad) expect(() => parseAdminAction(input), JSON.stringify(input)).toThrow(ValidationError)
    expect(parseAdminAction({ action: "jobs.prune", olderThanMs: 86_400_000, limit: 10_000, maxBatches: 10_000, confirm: true })).toBeDefined()
    expect(parseAdminAction({ action: "jobs.list", scope: { kind: "tenant", tenantId: "t" }, status: "dead_letter", limit: 200 })).toMatchObject({ scope: { kind: "tenant", tenantId: "t" } })
    expect(parseAdminAction({ action: "workflows.list", scope: { kind: "tenant", tenantId: "t" } })).toMatchObject({ scope: { kind: "tenant", tenantId: "t" } })
  })

  it("returns a copy: later changes to the input do not reach the parsed action", () => {
    const input = { action: "jobs.get", jobId: "j", scope: { kind: "tenant", tenantId: "t" } }
    const parsed = parseAdminAction(input) as unknown as { jobId: string; scope: { tenantId: string } }
    input.jobId = "other"
    input.scope.tenantId = "other"
    expect(parsed.jobId).toBe("j")
    expect(parsed.scope.tenantId).toBe("t")
  })

  it("drops undefined optional fields", () => {
    expect(Object.keys(parseAdminAction({ action: "jobs.list", status: undefined, limit: undefined }))).toEqual(["action"])
  })
})

describe("paging", () => {
  it("defaults and bounds the page", () => {
    expect(validateAdminPage({})).toEqual({ limit: DEFAULT_ADMIN_PAGE_LIMIT })
    expect(validateAdminPage({ limit: 1, cursor: "c" })).toEqual({ limit: 1, cursor: "c" })
    for (const limit of [0, -1, 201, 1.5, Number.NaN, Infinity]) expect(() => validateAdminPage({ limit })).toThrow(ConfigurationError)
    for (const cursor of ["", "a\u0007", "x".repeat(513)]) expect(() => validateAdminPage({ cursor })).toThrow(ConfigurationError)
    expect(validateAdminPage({ cursor: "x".repeat(512) }).cursor).toHaveLength(512)
  })

  it("splits limit + 1 rows into a page and a cursor", () => {
    expect(pageFromRows([1, 2, 3], 2, String)).toEqual({ items: [1, 2], nextCursor: "2" })
    expect(pageFromRows([1, 2], 2, String)).toEqual({ items: [1, 2], nextCursor: null })
    expect(pageFromRows([], 2, String)).toEqual({ items: [], nextCursor: null })
  })

  it("validates the three listings", () => {
    expect(validateJobList({ status: "failed", jobType: "t", limit: 5 })).toEqual({ limit: 5, status: "failed", jobType: "t" })
    expect(() => validateJobList({ status: "nope" as never })).toThrow(ConfigurationError)
    expect(() => validateJobList({ jobType: "" })).toThrow(ConfigurationError)
    expect(JOB_STATUSES).toHaveLength(7)
    expect(REQUEUEABLE_JOB_STATUSES).toEqual(["failed", "dead_letter"])
    expect(validateWorkflowList({ status: "waiting", scope: { kind: "tenant", tenantId: "t" } }).scope).toEqual({ kind: "tenant", field: "tenantId", value: "t" })
    expect(() => validateWorkflowList({ status: "x" as never })).toThrow(ConfigurationError)
    expect(() => validateWorkflowList({ workflowType: "" })).toThrow(ConfigurationError)
    expect(() => validateWorkflowList({ scope: { kind: "tenant" } as never })).toThrow(ConfigurationError)
    expect(WORKFLOW_STATUSES).toHaveLength(8)
    expect(workflowScopeMatch({ kind: "platform", platformKey: "p" })).toEqual({ kind: "platform", field: "platformKey", value: "p" })
    expect(workflowScopeMatch({ kind: "system", systemKey: "s" })).toEqual({ kind: "system", field: "systemKey", value: "s" })
    expect(workflowScopeMatch({ kind: "application", applicationKey: "a" })).toEqual({ kind: "application", field: "applicationKey", value: "a" })
    expect(validateOutboxList({ state: "pending", scopeId: scopeId })).toEqual({ limit: 50, state: "pending", scopeId })
    expect(() => validateOutboxList({ state: "x" as never })).toThrow(ConfigurationError)
    expect(() => validateOutboxList({ scopeId: "" as never })).toThrow(ConfigurationError)
    expect(OUTBOX_DELIVERY_STATES).toHaveLength(5)
  })
})

describe("workflow compensation retry", () => {
  const stuck = workflow("w", { status: "compensation_failed", outcome: "failed", compensationStack: ["undo-b", "undo-a"], stepAttempt: 4, revision: 9, wakeAt: new Date(T0.getTime() + 5), leaseOwner: "w1", claimToken: "t", leaseExpiresAt: T0, failure: { code: "STEP_FAILED", message: "boom", step: "undo-b", phase: "compensate", attempt: 4, at: T0 } })

  it("reopens compensation with a fresh budget, the stack and the failure kept, and no lease", () => {
    const next = retryWorkflowCompensation(stuck, new Date(T0.getTime() + 10))
    expect(next).toMatchObject({ status: "compensating", outcome: null, stepAttempt: 0, wakeAt: null, revision: 10, leaseOwner: null, claimToken: null, leaseExpiresAt: null, compensationStack: ["undo-b", "undo-a"], failure: { code: "STEP_FAILED" } })
    expect(next.updatedAt.getTime()).toBe(T0.getTime() + 10)
    expect(Object.isFrozen(next)).toBe(true)
  })

  it("refuses every other status and an empty stack", () => {
    for (const status of WORKFLOW_STATUSES.filter((entry) => entry !== "compensation_failed")) expect(() => retryWorkflowCompensation(workflow("w", { status }), T0), status).toThrow(WorkflowStateError)
    expect(() => retryWorkflowCompensation({ ...stuck, compensationStack: [] }, T0)).toThrow(WorkflowStateError)
  })
})

describe("outbox requeue", () => {
  it("sends only a dead-lettered delivery back to pending, keeping why it died", () => {
    const dead = delivery("m", { kind: "platform", platformKey: "default" }, { nextAttemptAt: T0.toISOString() })
    const next = requeueOutboxDelivery(dead)
    expect(next).toMatchObject({ state: "pending", attempt: 0, claim: null, lastFailure: { code: "PUBLISH_FAILED" } })
    expect(next).not.toHaveProperty("nextAttemptAt")
    expect(next.envelope).toBe(dead.envelope)
    expect(dead.state).toBe("dead_lettered")
  })

  it("refuses published, pending, claimed and retry-scheduled deliveries", () => {
    for (const state of ["published", "pending", "claimed", "retry_scheduled"] as const) expect(() => requeueOutboxDelivery(delivery("m", { kind: "platform", platformKey: "default" }, { state })), state).toThrow(ConflictError)
  })
})

describe("views", () => {
  it("never exposes a claim token, a fence or the stored authority", () => {
    const view = jobView(job("j", { claimToken: "tok", fence: { resource: "job:j", owner: "w", token: "tok" } as never, authority: {} as never, leaseOwner: "w" }), { includePayload: true })
    expect(JSON.stringify(view)).not.toContain("tok")
    expect(view.hasAuthority).toBe(true)
    expect(jobView(job("j")).hasAuthority).toBe(false)
    expect(jobView(job("j", { maxAttempts: 3 })).maxAttempts).toBe(3)
    expect(jobView(job("j")).maxAttempts).toBeNull()
    expect(workflowView(workflow("w", { claimToken: "tok" }))).not.toHaveProperty("claimToken")
    expect(outboxView(delivery("m", { kind: "platform", platformKey: "default" }, { state: "claimed", claim: { token: "tok", owner: "w", claimedAt: T0.toISOString(), leaseExpiresAt: T0.toISOString() } }))).toMatchObject({ claimOwner: "w" })
    expect(JSON.stringify(outboxView(delivery("m", { kind: "platform", platformKey: "default" }, { state: "claimed", claim: { token: "tok", owner: "w", claimedAt: T0.toISOString(), leaseExpiresAt: T0.toISOString() } }))).includes("tok")).toBe(false)
  })

  it("renders every date as an ISO string and every absent value as null", () => {
    const view = jobView(job("j", { nextAttemptAt: T0, startedAt: T0, completedAt: T0, leaseExpiresAt: T0 }))
    expect(view).toMatchObject({ runAt: T0.toISOString(), nextAttemptAt: T0.toISOString(), startedAt: T0.toISOString(), completedAt: T0.toISOString(), leaseExpiresAt: T0.toISOString() })
    expect(jobView(job("j"))).toMatchObject({ nextAttemptAt: null, startedAt: null, completedAt: null, leaseExpiresAt: null, lastError: null })
    const failing = workflowView(workflow("w", { wakeAt: T0, failure: { code: "X", message: "m", step: "s", phase: "execute", attempt: 1, at: T0 } }))
    expect(failing).toMatchObject({ wakeAt: T0.toISOString(), failure: { at: T0.toISOString() } })
    expect(workflowView(workflow("w"))).toMatchObject({ wakeAt: null, failure: null })
    expect(outboxView(delivery("m", { kind: "platform", platformKey: "default" }, { state: "published", publishedAt: T0.toISOString(), nextAttemptAt: T0.toISOString() }))).toMatchObject({ publishedAt: T0.toISOString(), nextAttemptAt: T0.toISOString() })
  })
})

describe("defineOperationsConfig", () => {
  const base = harness().config
  const without = (key: keyof typeof base) => { const { [key]: _removed, ...rest } = base; return rest as never }

  it("accepts the harness config and freezes it", () => {
    expect(Object.isFrozen(defineOperationsConfig({ ...base }))).toBe(true)
  })

  it("fails closed on a missing environment, operator or authorizer", () => {
    for (const key of ["environment", "operator", "authorize"] as const) expect(() => defineOperationsConfig(without(key)), key).toThrow(ConfigurationError)
    expect(() => defineOperationsConfig(null as never)).toThrow(ConfigurationError)
    expect(() => defineOperationsConfig({ ...base, environment: {} as never })).toThrow(ConfigurationError)
  })

  it("refuses an environment that already carries a request", () => {
    expect(() => defineOperationsConfig({ ...base, environment: { ...base.environment, request: {} as never } })).toThrow(/must not carry a request/)
  })

  it("checks the timeout", () => {
    for (const defaultTimeoutMs of [0, -1, 1.5, 86_400_001]) expect(() => defineOperationsConfig({ ...base, defaultTimeoutMs })).toThrow(ConfigurationError)
    expect(defineOperationsConfig({ ...base, defaultTimeoutMs: 1000 }).defaultTimeoutMs).toBe(1000)
  })
})
