import { expect } from "vitest"
import { TenantScopeViolationError } from "@xonava/core/domain"
import { createJobRegistry, dispatchDueJobs, materializeDueSchedules, type JobExecutionContext, type JobRequester, type JobStore, type ScheduleStore } from "@xonava/core/execution"
import { encodeDurableExecutionAuthority } from "@xonava/core/security"
import { createWorkflowRegistry, defineWorkflow, dispatchWorkflows, type WorkflowStepContext, type WorkflowStore } from "@xonava/core/workflow"
import { authorityFor } from "./executionAuthority.js"

/** What a dialect runner exposes so the authority scenarios run unchanged on PostgreSQL, MySQL and D1. */
export interface AuthorityBackend {
  readonly jobStore: JobStore
  readonly workflowStore: WorkflowStore
  readonly scheduleStore: ScheduleStore
  /** Inserts a due schedule row of the tenant, with `authority` as its stored column text (null: a row from before the column). */
  insertSchedule(args: { id: string; tenantId: string; jobType: string; jobVersion: number; authority: string | null }): Promise<void>
  rawAuthority(table: "jobs" | "workflows" | "schedules", id: string): Promise<string | null>
  /** Overwrites the stored column text, as a restore, a bug or an attacker with database access could. */
  setRawAuthority(table: "jobs" | "workflows", id: string, text: string): Promise<void>
}

export const tenantScope = (tenantId: string) => ({ kind: "tenant", tenantId }) as const
export const tenantRequester = (tenantId: string): JobRequester => ({ scope: "tenant", tenantId, actorId: "worker" })
/** The removed 0.4.x opt-in. A JS caller that still passes it must get no effect: authority-less records are never run. */
const REMOVED_LEGACY_OPT_IN = { mode: "system-identity", identityId: "migration-bot" } as const
const noRetry = { maxAttempts: 1, initialDelayMs: 10, backoffMultiplier: 2, maxDelayMs: 100, jitter: "none" } as const

function jobRegistry(type: string, seen: JobExecutionContext[]) {
  const registry = createJobRegistry()
  registry.register({
    type, version: 1, scope: "tenant", maxAttempts: 1, retryDelayMs: 0, retryBackoffMultiplier: 1,
    decodePayload: (input) => input as Record<string, unknown>,
    execute: async (execution) => { seen.push(execution); return { success: true } },
  })
  return registry
}

const dispatch = (backend: AuthorityBackend, registry: ReturnType<typeof createJobRegistry>, tenantId: string, workerId: string, extra: Record<string, unknown> = {}) =>
  dispatchDueJobs({ store: backend.jobStore, registry, workerId, leaseDurationMs: 30_000, claimLimit: 10, requester: tenantRequester(tenantId), ...extra } as never)

const newJob = (tenantId: string, type: string, key: string) => ({ executionScope: tenantScope(tenantId), jobType: type, jobVersion: 1, payload: { n: 1 }, runAt: new Date(Date.now() - 1_000), idempotencyKey: key })

/** A job enqueued with authority round-trips and runs with that authority's identity and scope, and only that. */
export async function assertJobRunsWithStoredAuthority(backend: AuthorityBackend, prefix: string): Promise<void> {
  const tenantId = `${prefix}-ta`
  const type = `${prefix}.job`
  const authority = authorityFor(tenantScope(tenantId), { actorId: "alice" })
  const requester = tenantRequester(tenantId)
  const enqueued = await backend.jobStore.enqueue({ requester, job: newJob(tenantId, type, `${prefix}-1`), authority })
  expect(enqueued.authority).toEqual(authority)
  const stored = await backend.rawAuthority("jobs", enqueued.id)
  expect(JSON.parse(stored!)).toEqual(JSON.parse(encodeDurableExecutionAuthority(authority)))
  expect((await backend.jobStore.getById({ id: enqueued.id, requester }))?.authority).toEqual(authority)

  const seen: JobExecutionContext[] = []
  const result = await dispatch(backend, jobRegistry(type, seen), tenantId, `${prefix}-runner`)
  expect(result).toMatchObject({ succeeded: 1, deadLettered: 0 })
  expect(seen).toHaveLength(1)
  expect(seen[0]!.authority.source).toBe("stored")
  expect(seen[0]!.authority.identity.actor.id).toBe("alice")
  expect(seen[0]!.authority.identity.subject.id).toBe("alice")
  expect(seen[0]!.authority.scope).toEqual(tenantScope(tenantId))
  expect(seen[0]!.executionScope).toEqual(tenantScope(tenantId))
}

/** Authority is never taken from caller data: forged, copied and cross-tenant authority is refused and nothing is stored. */
export async function assertForgedAuthorityRefused(backend: AuthorityBackend, prefix: string): Promise<void> {
  const tenantId = `${prefix}-tf`
  const type = `${prefix}.forged`
  const requester = tenantRequester(tenantId)
  const genuine = authorityFor(tenantScope(tenantId), { actorId: "alice" })
  await expect(backend.jobStore.enqueue({ requester, job: newJob(tenantId, type, `${prefix}-f1`), authority: { ...genuine } })).rejects.toThrow(/issued by createDurableExecutionAuthority/)
  await expect(backend.jobStore.enqueue({ requester, job: newJob(tenantId, type, `${prefix}-f2`), authority: JSON.parse(JSON.stringify(genuine)) })).rejects.toThrow(/issued/)
  await expect(backend.jobStore.enqueue({ requester, job: newJob(tenantId, type, `${prefix}-f3`), authority: authorityFor(tenantScope(`${tenantId}-other`)) })).rejects.toBeInstanceOf(TenantScopeViolationError)
  await expect(backend.jobStore.enqueue({ requester, job: newJob(tenantId, type, `${prefix}-f4`), authority: authorityFor(tenantScope(tenantId), { definitionVersion: 2 }) })).rejects.toThrow(/definition version/)
  // A forged field smuggled in the job itself is data, never authority: it is not persisted.
  const smuggled = await backend.jobStore.enqueue({ requester, job: { ...newJob(tenantId, type, `${prefix}-f5`), authority: genuine } as never })
  expect(smuggled.authority ?? null).toBeNull()
  expect(await backend.rawAuthority("jobs", smuggled.id)).toBeNull()
  await expect(backend.workflowStore.start({ id: `${prefix}-wf-forged`, workflowType: "x", workflowVersion: 1, executionScope: tenantScope(tenantId), initialStep: "a", variables: {}, authority: { ...genuine } })).rejects.toThrow(/issued/)
  expect(await backend.workflowStore.get(`${prefix}-wf-forged`)).toBeNull()
}

/** Rows without authority are never claimed or run (not even with the removed legacy option); a backfilled row runs; a corrupt or other-tenant authority fails closed. */
export async function assertMissingAndLegacyAuthority(backend: AuthorityBackend, prefix: string): Promise<void> {
  const tenantId = `${prefix}-tl`
  const type = `${prefix}.legacy`
  const requester = tenantRequester(tenantId)
  const missing = await backend.jobStore.enqueue({ requester, job: newJob(tenantId, type, `${prefix}-l1`) })
  expect(missing.authority ?? null).toBeNull()
  const seen: JobExecutionContext[] = []
  // Upgrade safety: the authority-less job is not claimed at all. It stays pending, untouched, and is counted.
  const closed = await dispatch(backend, jobRegistry(type, seen), tenantId, `${prefix}-closed`)
  expect(closed).toMatchObject({ claimed: 0, succeeded: 0, deadLettered: 0 })
  expect(seen).toHaveLength(0)
  const waiting = await backend.jobStore.getById({ id: missing.id, requester })
  expect(waiting).toMatchObject({ status: "pending", currentAttempt: 0, lastError: null })
  expect(await backend.jobStore.countWithoutAuthority!({ requester })).toBeGreaterThanOrEqual(1)

  // The removed legacyAuthority option does nothing: a caller that still passes it gets the same refusal.
  const legacy = await backend.jobStore.enqueue({ requester, job: newJob(tenantId, type, `${prefix}-l2`) })
  const ignored = await dispatch(backend, jobRegistry(type, seen), tenantId, `${prefix}-legacy`, { legacyAuthority: REMOVED_LEGACY_OPT_IN })
  expect(ignored).toMatchObject({ claimed: 0, succeeded: 0, deadLettered: 0 })
  expect(seen).toHaveLength(0)
  expect(await backend.jobStore.countWithoutAuthority!({ requester })).toBeGreaterThanOrEqual(2)

  // Backfilling the column from a trusted source is the way to drain them; the row then runs as its stored authority, not as a system identity.
  await backend.setRawAuthority("jobs", missing.id, encodeDurableExecutionAuthority(authorityFor(tenantScope(tenantId), { actorId: "backfill-actor" })))
  await backend.setRawAuthority("jobs", legacy.id, encodeDurableExecutionAuthority(authorityFor(tenantScope(tenantId), { actorId: "backfill-actor" })))
  const ran = await dispatch(backend, jobRegistry(type, seen), tenantId, `${prefix}-backfilled`)
  expect(ran).toMatchObject({ succeeded: 2, deadLettered: 0 })
  expect(seen.map((context) => context.authority.source)).toEqual(["stored", "stored"])
  expect(seen[0]!.authority.identity.actor.id).toBe("backfill-actor")
  expect(seen[0]!.authority.scope).toEqual(tenantScope(tenantId))
  expect((await backend.jobStore.getById({ id: legacy.id, requester }))?.status).toBe("succeeded")
  expect((await backend.jobStore.getById({ id: missing.id, requester }))?.status).toBe("succeeded")
  expect(await backend.jobStore.countWithoutAuthority!({ requester })).toBe(0)

  // A corrupt column is invalid, not missing: it is dead-lettered, never run.
  const corrupt = await backend.jobStore.enqueue({ requester, job: newJob(tenantId, type, `${prefix}-l3`), authority: authorityFor(tenantScope(tenantId)) })
  await backend.setRawAuthority("jobs", corrupt.id, "{not json")
  const invalid = await dispatch(backend, jobRegistry(type, seen), tenantId, `${prefix}-corrupt`)
  expect(invalid).toMatchObject({ succeeded: 0, deadLettered: 1 })
  expect((await backend.jobStore.getById({ id: corrupt.id, requester }))!.lastError).toContain("AUTHORITY_INVALID")

  // Tenant A authority on a tenant B row never runs.
  const other = `${prefix}-tm`
  const crossed = await backend.jobStore.enqueue({ requester: tenantRequester(other), job: newJob(other, type, `${prefix}-l4`), authority: authorityFor(tenantScope(other)) })
  await backend.setRawAuthority("jobs", crossed.id, encodeDurableExecutionAuthority(authorityFor(tenantScope(tenantId))))
  const mismatch = await dispatch(backend, jobRegistry(type, seen), other, `${prefix}-cross`)
  expect(mismatch).toMatchObject({ succeeded: 0, deadLettered: 1 })
  expect((await backend.jobStore.getById({ id: crossed.id, requester: tenantRequester(other) }))!.lastError).toContain("AUTHORITY_SCOPE_MISMATCH")
  expect(seen.filter((context) => context.authority.scope.kind === "tenant" && (context.authority.scope as { tenantId: string }).tenantId === other)).toHaveLength(0)
}

/** A `revalidate-on-run` policy is checked before the handler and a denial fails the job closed. */
export async function assertRevalidationOnRun(backend: AuthorityBackend, prefix: string): Promise<void> {
  const tenantId = `${prefix}-tr`
  const type = `${prefix}.revalidate`
  const requester = tenantRequester(tenantId)
  const policy = { kind: "revalidate-on-run", method: "identity-active" } as const
  const seen: JobExecutionContext[] = []
  const asked: string[] = []
  const grant = await backend.jobStore.enqueue({ requester, job: newJob(tenantId, type, `${prefix}-r1`), authority: authorityFor(tenantScope(tenantId), { actorId: "active", revalidation: policy }) })
  const allowed = await dispatch(backend, jobRegistry(type, seen), tenantId, `${prefix}-r-ok`, { authorityRevalidator: { revalidate: async (request: { authority: { provenance: { actor: { id: string } } } }) => { asked.push(request.authority.provenance.actor.id); return true } } })
  expect(allowed).toMatchObject({ succeeded: 1 })
  expect(asked).toEqual(["active"])
  expect((await backend.jobStore.getById({ id: grant.id, requester }))?.status).toBe("succeeded")

  const denied = await backend.jobStore.enqueue({ requester, job: newJob(tenantId, type, `${prefix}-r2`), authority: authorityFor(tenantScope(tenantId), { actorId: "disabled", revalidation: policy }) })
  const before = seen.length
  const result = await dispatch(backend, jobRegistry(type, seen), tenantId, `${prefix}-r-deny`, { authorityRevalidator: { revalidate: async () => false } })
  expect(result).toMatchObject({ succeeded: 0, deadLettered: 1 })
  expect(seen.length).toBe(before)
  expect((await backend.jobStore.getById({ id: denied.id, requester }))!.lastError).toContain("AUTHORITY_REVALIDATION_DENIED")
}

/** A workflow instance carries its authority; steps see only it, and an instance without one fails with a clear code. */
export async function assertWorkflowAuthority(backend: AuthorityBackend, prefix: string): Promise<void> {
  const tenantId = `${prefix}-tw`
  const type = `${prefix}.flow`
  const seen: WorkflowStepContext[] = []
  const registry = createWorkflowRegistry()
  registry.register(defineWorkflow({
    type, version: 1, initialStep: "a", decodeVariables: (value) => value as Record<string, unknown>,
    steps: { a: { name: "a", datasource: "primary", retry: noRetry, execute: async (context) => { seen.push(context); return { kind: "next", step: "b" } } }, b: { name: "b", datasource: "primary", retry: noRetry, execute: async (context) => { seen.push(context); return { kind: "complete" } } } },
  }))
  const run = (extra: Record<string, unknown> = {}) => dispatchWorkflows({ store: backend.workflowStore, registry, workerId: `${prefix}-wf-runner`, claimLimit: 20, leaseDurationMs: 30_000, ...extra } as never)
  const authority = authorityFor(tenantScope(tenantId), { actorId: "carol" })
  const withId = `${prefix}-wf-with`
  const started = await backend.workflowStore.start({ id: withId, workflowType: type, workflowVersion: 1, executionScope: tenantScope(tenantId), initialStep: "a", variables: {}, authority })
  expect(started.authority).toEqual(authority)
  const withoutId = `${prefix}-wf-without`
  await backend.workflowStore.start({ id: withoutId, workflowType: type, workflowVersion: 1, executionScope: tenantScope(tenantId), initialStep: "a", variables: {} })
  expect((await backend.workflowStore.get(withoutId))!.authority ?? null).toBeNull()

  await run()
  await run()
  const mine = seen.filter((context) => context.instanceId === withId)
  expect(mine.map((context) => context.authority.identity.actor.id)).toEqual(["carol", "carol"])
  expect(mine.every((context) => context.authority.source === "stored" && context.executionScope.kind === "tenant")).toBe(true)
  expect(await backend.workflowStore.get(withId)).toMatchObject({ status: "succeeded", authority })
  expect(JSON.parse((await backend.rawAuthority("workflows", withId))!)).toEqual(JSON.parse(encodeDurableExecutionAuthority(authority)))
  expect(seen.some((context) => context.instanceId === withoutId)).toBe(false)
  // Upgrade safety: the authority-less instance is not claimed; it waits untouched and is counted.
  expect(await backend.workflowStore.get(withoutId)).toMatchObject({ status: "pending", stepAttempt: 0, revision: 0 })
  expect(await backend.workflowStore.countWithoutAuthority!()).toBeGreaterThanOrEqual(1)

  const legacyId = `${prefix}-wf-legacy`
  await backend.workflowStore.start({ id: legacyId, workflowType: type, workflowVersion: 1, executionScope: tenantScope(tenantId), initialStep: "a", variables: {} })
  // The removed legacyAuthority option does nothing: a caller that still passes it gets the same refusal.
  await run({ legacyAuthority: REMOVED_LEGACY_OPT_IN })
  await run({ legacyAuthority: REMOVED_LEGACY_OPT_IN })
  expect(seen.some((context) => context.instanceId === legacyId)).toBe(false)
  expect(await backend.workflowStore.get(legacyId)).toMatchObject({ status: "pending", stepAttempt: 0, revision: 0 })
  // Backfilling the column from a trusted source drains it; it then runs as its stored authority.
  await backend.setRawAuthority("workflows", legacyId, encodeDurableExecutionAuthority(authorityFor(tenantScope(tenantId), { actorId: "backfill-actor" })))
  await run()
  await run()
  const legacy = seen.filter((context) => context.instanceId === legacyId)
  expect(legacy.map((context) => context.authority.source)).toEqual(["stored", "stored"])
  expect(legacy[0]!.authority.identity.actor.id).toBe("backfill-actor")
  expect((await backend.workflowStore.get(legacyId))!.status).toBe("succeeded")
}

/** A schedule's stored authority becomes the authority of each occurrence job, with the schedule as causation. */
export async function assertScheduleAuthority(backend: AuthorityBackend, prefix: string): Promise<void> {
  const tenantId = `${prefix}-ts`
  const type = `${prefix}.scheduled`
  const requester = tenantRequester(tenantId)
  const authority = authorityFor(tenantScope(tenantId), { actorId: "dave" })
  const scheduleId = `${prefix}-sched`
  await backend.insertSchedule({ id: scheduleId, tenantId, jobType: type, jobVersion: 1, authority: encodeDurableExecutionAuthority(authority) })
  expect(JSON.parse((await backend.rawAuthority("schedules", scheduleId))!)).toEqual(JSON.parse(encodeDurableExecutionAuthority(authority)))
  const result = await materializeDueSchedules({ scheduleStore: backend.scheduleStore, jobStore: backend.jobStore, workerId: `${prefix}-materializer`, limit: 100, now: new Date() })
  expect(result.errors).toEqual([])
  const [job] = await backend.jobStore.findPending({ requester, jobType: type })
  expect(job).toBeDefined()
  expect(job!.authority).toMatchObject({ causation: { kind: "schedule", scheduleId }, provenance: authority.provenance, scope: tenantScope(tenantId) })

  const seen: JobExecutionContext[] = []
  const ran = await dispatch(backend, jobRegistry(type, seen), tenantId, `${prefix}-sched-runner`)
  expect(ran).toMatchObject({ succeeded: 1 })
  expect(seen[0]!.authority.identity.actor.id).toBe("dave")

  // A schedule created before the column has no authority: its occurrence job carries none and fails closed.
  const oldId = `${prefix}-sched-old`
  const oldType = `${type}.old`
  await backend.insertSchedule({ id: oldId, tenantId, jobType: oldType, jobVersion: 1, authority: null })
  await materializeDueSchedules({ scheduleStore: backend.scheduleStore, jobStore: backend.jobStore, workerId: `${prefix}-materializer-old`, limit: 100, now: new Date() })
  const [oldJob] = await backend.jobStore.findPending({ requester, jobType: oldType })
  expect(oldJob!.authority ?? null).toBeNull()
}

export async function runAuthorityScenarios(backend: AuthorityBackend, prefix: string): Promise<void> {
  await assertJobRunsWithStoredAuthority(backend, prefix)
  await assertForgedAuthorityRefused(backend, prefix)
  await assertMissingAndLegacyAuthority(backend, prefix)
  await assertRevalidationOnRun(backend, prefix)
  await assertWorkflowAuthority(backend, prefix)
  await assertScheduleAuthority(backend, prefix)
}
