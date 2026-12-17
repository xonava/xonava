import { expect } from "vitest"
import { ConflictError, ConfigurationError, TenantScopeViolationError, ValidationError } from "@xonava/core/domain"
import { createJobRegistry, dispatchDueJobs, materializeDueSchedules, scheduleCorrelationId, type JobExecutionContext, type JobRequester, type JobStore, type NewSchedule, type ScheduleStore, type ScheduleWriteStore } from "@xonava/core/execution"
import { decodeDurableExecutionAuthority, encodeDurableExecutionAuthority } from "@xonava/core/security"
import { createWorkflowRegistry, defineWorkflow, dispatchWorkflows, type WorkflowStepContext, type WorkflowStore } from "@xonava/core/workflow"
import { authorityFor } from "./executionAuthority.js"

/** What a dialect runner exposes so the authority scenarios run unchanged on PostgreSQL, MySQL and D1. */
export interface AuthorityBackend {
  readonly jobStore: JobStore
  readonly workflowStore: WorkflowStore
  readonly scheduleStore: ScheduleStore & ScheduleWriteStore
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

/**
 * The framework's schedule create path, on the real stores: the authority it persists runs the occurrence jobs; forged, copied,
 * cast, cross-scope, wrong-version and other-principal authority creates nothing; the same request is idempotent and any other
 * request for the id is a conflict; reads and disables stay inside the requester's scope.
 */
export async function assertScheduleCreate(backend: AuthorityBackend, prefix: string): Promise<void> {
  const store = backend.scheduleStore
  const tenantId = `${prefix}-tc`
  const otherTenantId = `${prefix}-tc-other`
  const type = `${prefix}.created`
  const scope = tenantScope(tenantId)
  const erin = { scope: "tenant", tenantId, actorId: "erin" } as const
  const erinAuthority = authorityFor(scope, { actorId: "erin" })
  const past = new Date("2020-01-01T00:00:00.000Z")
  const definition = (id: string, over: Partial<NewSchedule> = {}): NewSchedule => ({ id, executionScope: scope, jobType: type, jobVersion: 1, payload: { n: 1 }, cronExpression: "*/5 * * * *", timezone: "UTC", ...over })
  const create = (schedule: NewSchedule, over: Partial<Parameters<ScheduleWriteStore["createSchedule"]>[0]> = {}) => store.createSchedule({ requester: erin, schedule, authority: erinAuthority, now: past, ...over })

  // Created with the caller's authority, first occurrence found from the creation time in the schedule's zone.
  const id = `${prefix}-created`
  const created = await create(definition(id))
  expect(created.created).toBe(true)
  expect(created.schedule).toMatchObject({ scheduleId: id, enabled: true, tenantId, executionScope: scope, jobType: type, jobVersion: 1, cronExpression: "*/5 * * * *", timezone: "UTC", lastStatus: null, lifecycle: { paused: false } })
  expect(created.schedule.nextRunAt!.toISOString()).toBe("2020-01-01T00:05:00.000Z")
  expect(JSON.parse(created.schedule.payload)).toEqual({ n: 1 })
  expect(created.schedule.authority).toEqual(erinAuthority)
  expect(JSON.parse((await backend.rawAuthority("schedules", id))!)).toEqual(JSON.parse(encodeDurableExecutionAuthority(erinAuthority)))
  expect(await store.getSchedule({ scheduleId: id, requester: erin })).toEqual(created.schedule)

  // Idempotent: the same request again is the existing schedule, whatever the payload's key order; a concurrent burst creates exactly one.
  expect(await create(definition(id))).toEqual({ created: false, schedule: created.schedule })
  const burstId = `${prefix}-burst`
  const burst = await Promise.all(Array.from({ length: 6 }, () => create(definition(burstId, { payload: { b: 2, a: 1 } }))))
  expect(burst.filter((result) => result.created)).toHaveLength(1)
  expect(new Set(burst.map((result) => result.schedule.scheduleId))).toEqual(new Set([burstId]))
  expect(JSON.parse(burst[0]!.schedule.payload)).toEqual({ a: 1, b: 2 })

  // Anything else for the id is a conflict that changes nothing: another definition, another principal, another tenant.
  await expect(create(definition(id, { cronExpression: "0 * * * *" }))).rejects.toBeInstanceOf(ConflictError)
  await expect(create(definition(id, { payload: { n: 2 } }))).rejects.toBeInstanceOf(ConflictError)
  await expect(create(definition(id), { requester: { ...erin, actorId: "mallory" }, authority: authorityFor(scope, { actorId: "mallory" }) })).rejects.toBeInstanceOf(ConflictError)
  const otherScope = tenantScope(otherTenantId)
  const otherRequester = { scope: "tenant", tenantId: otherTenantId, actorId: "erin" } as const
  await expect(store.createSchedule({ requester: otherRequester, schedule: definition(id, { executionScope: otherScope }), authority: authorityFor(otherScope, { actorId: "erin" }), now: past })).rejects.toBeInstanceOf(ConflictError)
  expect(await store.getSchedule({ scheduleId: id, requester: erin })).toEqual(created.schedule)
  expect(JSON.parse((await backend.rawAuthority("schedules", id))!)).toEqual(JSON.parse(encodeDurableExecutionAuthority(erinAuthority)))
  // Reads are scoped: another tenant, the platform and the system do not see it; the system requester sees only system schedules.
  expect(await store.getSchedule({ scheduleId: id, requester: otherRequester })).toBeNull()
  expect(await store.getSchedule({ scheduleId: id, requester: { scope: "platform", actorId: "erin" } })).toBeNull()
  expect(await store.getSchedule({ scheduleId: id, requester: { scope: "system" } })).toBeNull()
  expect(await store.getSchedule({ scheduleId: `${prefix}-nothing`, requester: erin })).toBeNull()

  // Refused without a trace: nothing core did not issue for this scope, version and actor creates a schedule.
  const refused: Array<[string, () => Promise<unknown>, new (...args: never[]) => Error]> = []
  const attempt = (name: string, over: Partial<Parameters<ScheduleWriteStore["createSchedule"]>[0]>, expected: new (...args: never[]) => Error, schedule: Partial<NewSchedule> = {}) => {
    const refusedId = `${prefix}-refused-${refused.length}-${name.replace(/\W+/g, "-")}`
    refused.push([refusedId, () => create(definition(refusedId, schedule), over), expected])
  }
  const plain = JSON.parse(encodeDurableExecutionAuthority(erinAuthority))
  attempt("no-authority", { authority: undefined as never }, ValidationError)
  attempt("spread", { authority: { ...erinAuthority } }, ConfigurationError)
  attempt("frozen-spread", { authority: Object.freeze({ ...erinAuthority }) }, ConfigurationError)
  attempt("json-round-trip", { authority: plain }, ConfigurationError)
  attempt("decoded-copy", { authority: decodeDurableExecutionAuthority(encodeDurableExecutionAuthority(erinAuthority)) }, ConfigurationError)
  attempt("cast", { authority: { format: "framework.execution-authority", formatVersion: 1, scope } as never }, ConfigurationError)
  attempt("other-scope", { authority: authorityFor(otherScope, { actorId: "erin" }) }, TenantScopeViolationError)
  attempt("other-version", { authority: authorityFor(scope, { actorId: "erin", definitionVersion: 2 }) }, ConfigurationError)
  attempt("as-another-principal", { authority: authorityFor(scope, { actorId: "alice" }) }, TenantScopeViolationError)
  attempt("requester-of-another-tenant", { requester: otherRequester }, TenantScopeViolationError)
  attempt("platform-requester", { requester: { scope: "platform", actorId: "erin" } }, TenantScopeViolationError)
  attempt("bad-cron", {}, ValidationError, { cronExpression: "61 * * * *" })
  attempt("bad-zone", {}, ValidationError, { timezone: "Mars/Olympus" })
  attempt("no-future-occurrence", {}, ValidationError, { cronExpression: "0 0 31 2 *" })
  attempt("bad-payload", {}, ValidationError, { payload: [] as never })
  for (const [refusedId, run, expected] of refused) {
    await expect(run(), refusedId).rejects.toBeInstanceOf(expected)
    expect(await store.getSchedule({ scheduleId: refusedId, requester: erin }), refusedId).toBeNull()
    expect(await backend.rawAuthority("schedules", refusedId), refusedId).toBeNull()
  }

  // The stored authority runs every occurrence: the job carries the creator's identity with this schedule as causation.
  const materialized = await materializeDueSchedules({ scheduleStore: store, jobStore: backend.jobStore, workerId: `${prefix}-create-materializer`, limit: 100, now: new Date() })
  expect(materialized.errors).toEqual([])
  const jobs = await backend.jobStore.findPending({ requester: tenantRequester(tenantId), jobType: type })
  const mine = jobs.filter((job) => job.correlationId === scheduleCorrelationId(id))
  expect(mine).toHaveLength(1)
  expect(mine[0]!.authority).toMatchObject({ causation: { kind: "schedule", scheduleId: id }, provenance: erinAuthority.provenance, scope, definitionVersion: 1 })
  const seen: JobExecutionContext[] = []
  const ran = await dispatch(backend, jobRegistry(type, seen), tenantId, `${prefix}-create-runner`)
  expect(ran.succeeded).toBeGreaterThanOrEqual(1)
  expect(seen.length).toBeGreaterThanOrEqual(1)
  expect(seen.every((execution) => execution.authority.identity.actor.id === "erin" && execution.authority.source === "stored")).toBe(true)

  // Disable stops the schedule; only its own scope reaches it; repeating it is harmless.
  const stoppedId = `${prefix}-stopped`
  const stoppedType = `${type}.stopped`
  await create(definition(stoppedId, { jobType: stoppedType }))
  expect(await store.disableSchedule({ scheduleId: stoppedId, requester: otherRequester })).toBe(false)
  expect(await store.disableSchedule({ scheduleId: stoppedId, requester: { scope: "platform", actorId: "erin" } })).toBe(false)
  expect(await store.disableSchedule({ scheduleId: `${prefix}-nothing`, requester: erin })).toBe(false)
  expect((await store.getSchedule({ scheduleId: stoppedId, requester: erin }))!.enabled).toBe(true)
  expect(await store.disableSchedule({ scheduleId: stoppedId, requester: erin })).toBe(true)
  expect(await store.disableSchedule({ scheduleId: stoppedId, requester: erin })).toBe(true)
  expect((await store.getSchedule({ scheduleId: stoppedId, requester: erin }))!.enabled).toBe(false)
  await materializeDueSchedules({ scheduleStore: store, jobStore: backend.jobStore, workerId: `${prefix}-create-materializer-2`, limit: 100, now: new Date() })
  expect(await backend.jobStore.findPending({ requester: tenantRequester(tenantId), jobType: stoppedType })).toEqual([])
  // A replay of the original request after the schedule was disabled still finds it (disabled is runtime state, not definition).
  expect((await create(definition(stoppedId, { jobType: stoppedType }))).created).toBe(false)
}

export async function runAuthorityScenarios(backend: AuthorityBackend, prefix: string): Promise<void> {
  await assertJobRunsWithStoredAuthority(backend, prefix)
  await assertForgedAuthorityRefused(backend, prefix)
  await assertMissingAndLegacyAuthority(backend, prefix)
  await assertRevalidationOnRun(backend, prefix)
  await assertWorkflowAuthority(backend, prefix)
  await assertScheduleAuthority(backend, prefix)
  await assertScheduleCreate(backend, prefix)
}
