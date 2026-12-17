import { expect } from "vitest"
import { encodeExecutionScopeId, freezeRequestContext, type RequestContext } from "@xonava/core/domain"
import { createJobRegistry, createScheduleFromOperation, disableScheduleFromOperation, dispatchDueJobs, materializeDueSchedules, scheduleCorrelationId, type JobExecutionContext, type JobStore, type ScheduleStore, type ScheduleWriteStore } from "@xonava/core/execution"
import { createOperationContext, runOperation, type AtomicBatchOperationDefinition, type MutationOperationContext, type StandardMutationOperationDefinition } from "@xonava/core/operation"
import type { PersistenceProvider } from "@xonava/core/persistence"
import { createUnrestrictedMutationPlan } from "@xonava/core/security"
import { createWorkflowRegistry, defineWorkflow, dispatchWorkflows, type WorkflowStepContext, type WorkflowStore } from "@xonava/core/workflow"
import { principal } from "./executionAuthority.js"
import { tenantRequester, tenantScope } from "./executionAuthorityScenarios.js"

export interface OperationAuthorityHarness {
  /** The provider the operation runs against. Standard mutations need interactive transactions; D1 supplies an atomic-batch provider. */
  readonly persistence: PersistenceProvider
  readonly jobStore: JobStore
  readonly workflowStore: WorkflowStore
  /** When given, the operation also creates a schedule through `createScheduleFromOperation`, and a second operation disables it. */
  readonly scheduleStore?: ScheduleStore & ScheduleWriteStore
  /** `standard`: a transactional mutation (PostgreSQL, MySQL). `atomic-batch`: the D1 shape, where a mutation is a batch. */
  readonly shape: "standard" | "atomic-batch"
}

const noRetry = { maxAttempts: 1, initialDelayMs: 10, backoffMultiplier: 2, maxDelayMs: 100, jitter: "none" } as const
const GRANT_AT = "2026-01-01T00:00:00.000Z"

/** A live, validated request of `actor` in the tenant, routed to `operationKey` (the way the HTTP adapter freezes one). */
function requestOf(tenantId: string, actorId: string, operationKey: string): RequestContext {
  const scope = tenantScope(tenantId)
  const actor = principal(actorId)
  const authority = {
    identity: { actor, subject: actor }, correlationId: `corr-${operationKey}`,
    grant: {
      grantId: `grant-${actorId}`, source: { kind: "route", routeKey: operationKey }, target: { scope, scopeId: encodeExecutionScopeId(scope) }, purpose: "enqueue", reason: "request", issuedAt: GRANT_AT,
      policy: { policyKey: "orders", policyVersion: 3, policyDigest: "digest-3", evaluatedAt: GRANT_AT, authorizationModel: "snapshot" }, delegationChain: [], impersonation: { kind: "none" },
    },
  }
  return freezeRequestContext({
    requestId: `req-${operationKey}`, correlationId: authority.correlationId, identity: authority.identity, scope, scopeId: encodeExecutionScopeId(scope), authority,
    route: { routeKey: operationKey, definitionVersion: 1, operationKey }, signal: new AbortController().signal,
  } as never)
}

/**
 * A real operation, run through the operation pipeline with its request, authorizes with a plan, captures the deferred-work authority
 * (`captureExecutionAuthority`) and hands a job and a workflow instance to the real stores. The real dispatchers then run both, and
 * the handlers observe exactly the operation's identity, scope, causation and authorization basis: nothing ambient.
 */
export async function assertOperationEnqueuesWithItsOwnAuthority(harness: OperationAuthorityHarness, prefix: string): Promise<void> {
  const tenantId = `${prefix}-tenant`
  const scope = tenantScope(tenantId)
  const jobType = `${prefix}.operation.job`
  const workflowType = `${prefix}.operation.flow`
  const key = `${prefix}.enqueue-work`
  const alice = principal("alice")
  const plan = () => createUnrestrictedMutationPlan({ identity: { actor: alice, subject: alice }, scope, writableFields: new Set(["status"]) })
  const authorization = { authorize: async () => ({ allowed: true, plan: plan() }) }
  const captured: string[] = []

  const scheduleJobType = `${prefix}.operation.scheduled`
  const scheduleId = `${prefix}-op-schedule`
  const scheduleJobs = createJobRegistry()
  scheduleJobs.register({ type: scheduleJobType, version: 1, scope: "tenant", maxAttempts: 1, retryDelayMs: 0, retryBackoffMultiplier: 1, decodePayload: (input) => input as Record<string, unknown>, execute: async () => ({ success: true }) })
  const enqueueWork = async (operation: Pick<MutationOperationContext, "operationId" | "captureExecutionAuthority" | "services">): Promise<string> => {
    const jobAuthority = operation.captureExecutionAuthority({ definitionVersion: 1 })
    await harness.jobStore.enqueue({ requester: tenantRequester(tenantId), job: { executionScope: scope, jobType, jobVersion: 1, payload: { from: operation.operationId }, runAt: new Date(Date.now() - 1_000) }, authority: jobAuthority })
    const flowAuthority = operation.captureExecutionAuthority({ definitionVersion: 1 })
    await harness.workflowStore.start({ id: `${prefix}-flow`, workflowType, workflowVersion: 1, executionScope: scope, initialStep: "only", variables: {}, authority: flowAuthority })
    if (harness.scheduleStore !== undefined) {
      const result = await createScheduleFromOperation({ operation, store: harness.scheduleStore, jobs: scheduleJobs, schedule: { id: scheduleId, jobType: scheduleJobType, jobVersion: 1, payload: {}, cronExpression: "*/5 * * * *" } })
      expect(result.created).toBe(true)
    }
    captured.push(operation.operationId)
    return operation.operationId
  }

  const standard: StandardMutationOperationDefinition<Record<string, never>, string> = {
    key, kind: "mutation", idempotency: { mode: "forbidden" }, authorization, atomicity: { kind: "standard", mode: "required" },
    execute: async ({ operation }) => enqueueWork(operation),
  }
  const batch: AtomicBatchOperationDefinition<Record<string, never>, string, { kind: "noop" }> = {
    key, kind: "mutation", idempotency: { mode: "forbidden" }, authorization: { authorize: async () => ({ allowed: true }) }, atomicity: { kind: "atomic-batch" },
    // Opaque adapter commands: no authorization plan can constrain them, so the run below opts out of strict mutation authority.
    prepare: async ({ operation }) => {
      const result = await enqueueWork(operation)
      return { commands: [{ kind: "noop" }], result }
    },
  }
  const definition = (harness.shape === "standard" ? standard : batch) as never
  const environment = { ...createOperationContext({ persistence: harness.persistence, runtimeCapabilities: { deferredExecution: false, cache: false }, ...(harness.shape === "standard" ? {} : { requireMutationPlan: false }) }), request: requestOf(tenantId, "alice", key) }
  const operationId = (await runOperation({ operation: environment as never, definition, input: {} })) as string
  expect(captured).toEqual([operationId])

  const stored = await harness.jobStore.findPending({ requester: tenantRequester(tenantId), jobType })
  expect(stored).toHaveLength(1)
  expect(stored[0]!.authority).toMatchObject({ causation: { kind: "operation", operationId, operationKey: key }, scope, provenance: { actor: { id: "alice" }, subject: { id: "alice" }, grantId: "grant-alice" } })
  expect(stored[0]!.authority!.basis).toMatchObject(harness.shape === "standard" ? { kind: "authorization-plan", action: "unrestricted-mutation" } : { kind: "grant" })

  const jobs: JobExecutionContext[] = []
  const jobRegistry = createJobRegistry()
  jobRegistry.register({ type: jobType, version: 1, scope: "tenant", maxAttempts: 1, retryDelayMs: 0, retryBackoffMultiplier: 1, decodePayload: (input) => input as Record<string, unknown>, execute: async (execution) => { jobs.push(execution); return { success: true } } })
  // No legacy opt-in, no ambient identity: the run context can only come from the stored authority.
  const ran = await dispatchDueJobs({ store: harness.jobStore, registry: jobRegistry, workerId: `${prefix}-job-worker`, leaseDurationMs: 30_000, claimLimit: 10, requester: tenantRequester(tenantId) })
  expect(ran).toMatchObject({ succeeded: 1, deadLettered: 0 })
  expect(jobs).toHaveLength(1)
  expect(jobs[0]!.authority).toMatchObject({ source: "stored", identity: { actor: { id: "alice" }, subject: { id: "alice" } }, scope })
  expect(jobs[0]!.authority.authority!.causation).toEqual({ kind: "operation", operationId, operationKey: key })
  expect(jobs[0]!.executionScope).toEqual(scope)
  expect(jobs[0]!.tenantId).toBe(tenantId)

  const steps: WorkflowStepContext[] = []
  const workflowRegistry = createWorkflowRegistry()
  workflowRegistry.register(defineWorkflow({
    type: workflowType, version: 1, initialStep: "only", decodeVariables: (value) => value as Record<string, unknown>,
    steps: { only: { name: "only", datasource: "primary", retry: noRetry, execute: async (context) => { steps.push(context); return { kind: "complete" } } } },
  }))
  await dispatchWorkflows({ store: harness.workflowStore, registry: workflowRegistry, workerId: `${prefix}-flow-worker`, claimLimit: 20, leaseDurationMs: 30_000 })
  const mine = steps.filter((context) => context.instanceId === `${prefix}-flow`)
  expect(mine).toHaveLength(1)
  expect(mine[0]!.authority).toMatchObject({ source: "stored", identity: { actor: { id: "alice" } }, scope })
  expect(mine[0]!.authority.authority!.causation).toEqual({ kind: "operation", operationId, operationKey: key })
  expect(await harness.workflowStore.get(`${prefix}-flow`)).toMatchObject({ status: "succeeded" })
  if (harness.scheduleStore === undefined) return
  // The schedule the operation created carries that operation's authority; its occurrence jobs derive from it with the schedule as causation.
  const requester = tenantRequester(tenantId)
  const storedSchedule = await harness.scheduleStore.getSchedule({ scheduleId, requester: { scope: "tenant", tenantId, actorId: "alice" } })
  expect(storedSchedule).toMatchObject({ scheduleId, executionScope: scope, jobType: scheduleJobType, enabled: true })
  expect(storedSchedule!.authority).toMatchObject({ causation: { kind: "operation", operationId, operationKey: key }, scope, definitionVersion: 1, definitionVersionRule: "exact", provenance: { actor: { id: "alice" }, subject: { id: "alice" }, grantId: "grant-alice" } })
  expect(storedSchedule!.authority!.basis).toMatchObject(harness.shape === "standard" ? { kind: "authorization-plan", action: "unrestricted-mutation" } : { kind: "grant" })
  const later = new Date(Date.now() + 10 * 60_000)
  const materialized = await materializeDueSchedules({ scheduleStore: harness.scheduleStore, jobStore: harness.jobStore, workerId: `${prefix}-sched-worker`, limit: 100, now: later })
  expect(materialized.errors).toEqual([])
  const occurrence = (await harness.jobStore.findPending({ requester, jobType: scheduleJobType })).filter((job) => job.correlationId === scheduleCorrelationId(scheduleId))
  expect(occurrence).toHaveLength(1)
  expect(occurrence[0]!.authority).toMatchObject({ causation: { kind: "schedule", scheduleId }, scope, provenance: { actor: { id: "alice" } }, definitionVersion: 1 })

  // Another operation of a different tenant cannot disable it; the owner's operation can, and the schedule stops.
  const disable = async (tenant: string, actor: string, operationKey: string): Promise<boolean> => {
    const definition = { key: operationKey, kind: "mutation", idempotency: { mode: "forbidden" }, atomicity: harness.shape === "standard" ? { kind: "standard", mode: "required" } : { kind: "atomic-batch" },
      authorization: harness.shape === "standard" ? { authorize: async () => ({ allowed: true, plan: createUnrestrictedMutationPlan({ identity: { actor: principal(actor), subject: principal(actor) }, scope: tenantScope(tenant), writableFields: new Set(["status"]) }) }) } : { authorize: async () => ({ allowed: true }) },
      ...(harness.shape === "standard" ? { execute: async ({ operation }: { operation: MutationOperationContext }) => disableScheduleFromOperation({ operation, store: harness.scheduleStore!, scheduleId }) } : { prepare: async ({ operation }: { operation: MutationOperationContext }) => ({ commands: [{ kind: "noop" }], result: await disableScheduleFromOperation({ operation, store: harness.scheduleStore!, scheduleId }) }) }),
    }
    const environment = { ...createOperationContext({ persistence: harness.persistence, runtimeCapabilities: { deferredExecution: false, cache: false }, ...(harness.shape === "standard" ? {} : { requireMutationPlan: false }) }), request: requestOf(tenant, actor, operationKey) }
    return (await runOperation({ operation: environment as never, definition: definition as never, input: {} })) as boolean
  }
  expect(await disable(`${tenantId}-other`, "mallory", `${prefix}.disable-foreign`)).toBe(false)
  expect((await harness.scheduleStore.getSchedule({ scheduleId, requester }))!.enabled).toBe(true)
  expect(await disable(tenantId, "alice", `${prefix}.disable-own`)).toBe(true)
  expect((await harness.scheduleStore.getSchedule({ scheduleId, requester }))!.enabled).toBe(false)
}
