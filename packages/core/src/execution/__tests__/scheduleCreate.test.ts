import { describe, expect, it } from "vitest"
import { ConflictError, ConfigurationError, TenantScopeViolationError, ValidationError, encodeExecutionScopeId, freezeRequestContext, type RequestContext } from "../../domain"
import { createMutationOperationContext, createOperationContext, createOperationRunContext } from "../../operation/operationContext"
import { createUnrestrictedMutationPlan } from "../../security/authorizedExecutionPlan"
import { decodeDurableExecutionAuthority, encodeDurableExecutionAuthority } from "../../security/durableExecutionAuthority"
import { JobDefinitionUnavailableError, createJobRegistry } from "../jobRegistry"
import {
  createScheduleFromOperation, disableScheduleFromOperation, prepareScheduleCreate, scheduleCreateMatches, scheduleIdConflict,
  type CreateScheduleArgs, type CreateScheduleResult, type NewSchedule, type PreparedSchedule, type ScheduleWriteStore, type StoredSchedule,
} from "../scheduleCreate"
import type { JobDefinition, JobExecutionScope, JobRequester } from "../types"
import { testAuthority } from "./authorityFixtures"

const TENANT_A: JobExecutionScope = { kind: "tenant", tenantId: "a" }
const TENANT_B: JobExecutionScope = { kind: "tenant", tenantId: "b" }
const NOW = new Date("2026-03-10T12:00:00.000Z")
const requesterA: JobRequester = { scope: "tenant", tenantId: "a", actorId: "user-1" }

function schedule(over: Partial<NewSchedule> = {}): NewSchedule {
  return { id: "nightly", executionScope: TENANT_A, jobType: "report.build", jobVersion: 1, payload: { b: 2, a: 1 }, cronExpression: "0 3 * * *", timezone: "Europe/Berlin", ...over }
}
function args(over: Partial<CreateScheduleArgs> = {}): CreateScheduleArgs {
  return { requester: requesterA, schedule: schedule(), authority: testAuthority(TENANT_A), now: NOW, ...over }
}
function prepared(over: Partial<CreateScheduleArgs> = {}): PreparedSchedule { return prepareScheduleCreate(args(over)) }

describe("prepareScheduleCreate", () => {
  it("validates, normalizes and finds the first occurrence in the schedule's time zone", () => {
    const result = prepared()
    expect(result).toMatchObject({ id: "nightly", scope: "tenant", tenantId: "a", jobType: "report.build", jobVersion: 1, timezone: "Europe/Berlin", payload: '{"a":1,"b":2}', overlapPolicy: { type: "allow" }, misfirePolicy: { type: "fire_now" } })
    // 03:00 in Berlin (CET, UTC+1) on the next day.
    expect(result.nextRunAt.toISOString()).toBe("2026-03-11T02:00:00.000Z")
    expect(result.lifecycle).toEqual({ paused: false })
    expect(result.authorityJson).toBe(encodeDurableExecutionAuthority(result.authority))
    expect(Object.isFrozen(result)).toBe(true)
  })

  it("defaults the time zone to UTC", () => {
    const { timezone: _, ...rest } = schedule()
    const result = prepared({ schedule: rest as NewSchedule })
    expect(result.timezone).toBe("UTC")
    expect(result.nextRunAt.toISOString()).toBe("2026-03-11T03:00:00.000Z")
  })

  it("fails closed without authority", () => {
    expect(() => prepared({ authority: undefined as never })).toThrow(/no authority/)
    expect(() => prepared({ authority: null as never })).toThrow(/no authority/)
  })

  it.each([
    ["a literal", (a: ReturnType<typeof testAuthority>) => JSON.parse(JSON.stringify(a))],
    ["a spread copy", (a: ReturnType<typeof testAuthority>) => ({ ...a })],
    ["a frozen spread copy", (a: ReturnType<typeof testAuthority>) => Object.freeze({ ...a })],
    ["a JSON round trip", (a: ReturnType<typeof testAuthority>) => JSON.parse(encodeDurableExecutionAuthority(a))],
    ["a decoded copy", (a: ReturnType<typeof testAuthority>) => decodeDurableExecutionAuthority(encodeDurableExecutionAuthority(a))],
    ["a cast", () => ({ format: "framework.execution-authority", formatVersion: 1, scope: TENANT_A }) as never],
  ])("refuses authority that core did not issue: %s", (_name, forge) => {
    expect(() => prepared({ authority: forge(testAuthority(TENANT_A)) })).toThrow(ConfigurationError)
  })

  it("refuses authority issued for another scope, another job version or another actor", () => {
    expect(() => prepared({ authority: testAuthority(TENANT_B) })).toThrow(TenantScopeViolationError)
    expect(() => prepared({ authority: testAuthority(TENANT_A, { definitionVersion: 2 }) })).toThrow(/definition version 2/)
    // Scheduling as another principal: the authority is alice's, the requester is bob.
    expect(() => prepared({ authority: testAuthority(TENANT_A, { actorId: "alice" }), requester: { scope: "tenant", tenantId: "a", actorId: "bob" } })).toThrow(/another actor/)
    expect(() => prepared({ authority: testAuthority({ kind: "platform", platformKey: "default" }, { actorId: "alice" }), schedule: schedule({ executionScope: { kind: "platform", platformKey: "default" } }), requester: { scope: "platform", actorId: "bob" } })).toThrow(/another actor/)
  })

  it("refuses a requester outside the schedule's scope", () => {
    expect(() => prepared({ requester: { scope: "tenant", tenantId: "b", actorId: "user-1" } })).toThrow(TenantScopeViolationError)
    const platform = { kind: "platform", platformKey: "default" } as const
    expect(() => prepared({ schedule: schedule({ executionScope: platform }), authority: testAuthority(platform), requester: requesterA })).toThrow(TenantScopeViolationError)
    const system = { kind: "system", systemKey: "framework" } as const
    expect(() => prepared({ schedule: schedule({ executionScope: system }), authority: testAuthority(system), requester: { scope: "platform", actorId: "user-1" } })).toThrow(TenantScopeViolationError)
    expect(prepared({ schedule: schedule({ executionScope: system }), authority: testAuthority(system), requester: { scope: "system" } }).scope).toBe("system")
  })

  it("refuses an application scope", () => {
    const application = { kind: "application", applicationKey: "app" } as never
    expect(() => prepared({ schedule: schedule({ executionScope: application }) })).toThrow(/application scope/)
  })

  it.each([
    ["an empty cron expression", { cronExpression: "" }, /cronExpression/],
    ["a cron expression with the wrong field count", { cronExpression: "* * * *" }, /exactly 5 fields/],
    ["a cron field out of range", { cronExpression: "61 * * * *" }, /cron expression or time zone is invalid/],
    ["an unknown time zone", { timezone: "Mars/Olympus" }, /Invalid timezone/],
    ["an empty time zone", { timezone: "" }, /timezone/],
    ["an expression with no future occurrence", { cronExpression: "0 0 31 2 *" }, /no future occurrence/],
    ["an empty id", { id: "" }, /id must be a non-empty string/],
    ["a blank id", { id: "  " }, /id must be a non-empty string/],
    ["an id over its column", { id: "x".repeat(101) }, /exceeds the maximum of 100 bytes/],
    ["an empty job type", { jobType: "" }, /jobType/],
    ["a zero job version", { jobVersion: 0 }, /jobVersion/],
    ["a fractional job version", { jobVersion: 1.5 }, /jobVersion/],
    ["an array payload", { payload: [] as never }, /payload must be a JSON object/],
    ["a null payload", { payload: null as never }, /payload must be a JSON object/],
    ["a payload that is not durable JSON", { payload: { n: Number.NaN } }, /not durable JSON/],
    ["an oversized payload", { payload: { big: "x".repeat(1024 * 1024 + 1) } }, /exceeds the maximum/],
    ["an unknown overlap policy", { overlapPolicy: { type: "pile" } as never }, /overlapPolicy/],
    ["an unknown misfire policy", { misfirePolicy: { type: "wing_it" } as never }, /misfirePolicy/],
    ["an empty effective range", { lifecycle: { effectiveFrom: "2026-05-01T00:00:00.000Z", effectiveUntil: "2026-04-01T00:00:00.000Z" } }, /effective range is empty/],
    ["a negative occurrence count", { lifecycle: { remainingOccurrences: -1 } }, /remainingOccurrences/],
    ["a non-boolean paused flag", { lifecycle: { paused: "yes" as never } }, /paused/],
    ["an owner over its column", { lifecycle: { owner: "o".repeat(101) } }, /exceeds the maximum of 100 bytes/],
    ["a description over its column", { lifecycle: { description: "d".repeat(256) } }, /exceeds the maximum of 255 bytes/],
  ])("refuses %s", (_name, over, message) => {
    const attempt = (): PreparedSchedule => prepared({ schedule: schedule(over) })
    expect(attempt).toThrow(message)
    expect(attempt).toThrow(/ValidationError|Schedule|Fix:|must|exceeds|Invalid/)
  })

  it("reports a request problem as ValidationError and never as an authority or scope fault", () => {
    expect(() => prepared({ schedule: schedule({ cronExpression: "nope" }) })).toThrow(ValidationError)
    expect(() => prepared({ schedule: schedule({ timezone: "Nowhere/Land" }) })).toThrow(ValidationError)
    expect(() => prepared({ schedule: schedule({ lifecycle: { remainingOccurrences: 1.5 } }) })).toThrow(ValidationError)
  })

  it("refuses an invalid creation time", () => {
    expect(() => prepared({ now: new Date(Number.NaN) })).toThrow(/creation time/)
  })

  it("keeps a lifecycle the caller set", () => {
    const result = prepared({ schedule: schedule({ lifecycle: { owner: "ops", description: "d", remainingOccurrences: 3, effectiveFrom: "2026-04-01T00:00:00.000Z", paused: true } }) })
    expect(result.lifecycle).toEqual({ paused: true, owner: "ops", description: "d", remainingOccurrences: 3, effectiveFrom: "2026-04-01T00:00:00.000Z" })
  })
})

function existing(over: Partial<StoredSchedule> = {}, from: PreparedSchedule = prepared()): StoredSchedule {
  return {
    scheduleId: from.id, executionScope: from.executionScope, scope: from.scope, tenantId: from.tenantId, jobType: from.jobType, jobVersion: from.jobVersion,
    payload: JSON.stringify({ b: 2, a: 1 }), cronExpression: from.cronExpression, timezone: from.timezone, enabled: true, overlapPolicy: from.overlapPolicy,
    misfirePolicy: from.misfirePolicy, nextRunAt: from.nextRunAt, lastRunAt: null, lastStatus: null, lifecycle: from.lifecycle, authority: from.authority, ...over,
  }
}

describe("scheduleCreateMatches", () => {
  it("matches the same request, whatever the key order of its payload, and after the schedule ran or was disabled", () => {
    expect(scheduleCreateMatches(existing(), prepared())).toBe(true)
    expect(scheduleCreateMatches(existing({ enabled: false, lastStatus: "fired", lastRunAt: NOW, nextRunAt: null }), prepared())).toBe(true)
    // A different operation of the same actor issues different authority: still the same principal.
    expect(scheduleCreateMatches(existing({ authority: testAuthority(TENANT_A, { causation: { kind: "operation", operationId: "op-9", operationKey: "k" } }) }), prepared())).toBe(true)
  })

  it.each([
    ["job type", { jobType: "other" }],
    ["job version", { jobVersion: 2 }],
    ["payload", { payload: JSON.stringify({ a: 1 }) }],
    ["unparsable payload", { payload: "{" }],
    ["cron expression", { cronExpression: "0 4 * * *" }],
    ["time zone", { timezone: "UTC" }],
    ["overlap policy", { overlapPolicy: { type: "skip" } as const }],
    ["misfire policy", { misfirePolicy: { type: "skip" } as const }],
    ["scope", { executionScope: TENANT_B }],
    ["lifecycle", { lifecycle: { paused: true } }],
    ["owner", { lifecycle: { paused: false, owner: "ops" } }],
    ["window start", { lifecycle: { paused: false, effectiveFrom: "2026-04-01T00:00:00.000Z" } }],
    ["window end", { lifecycle: { paused: false, effectiveUntil: "2026-04-01T00:00:00.000Z" } }],
  ])("does not match another %s", (_name, over) => {
    expect(scheduleCreateMatches(existing(over as Partial<StoredSchedule>), prepared())).toBe(false)
  })

  it("does not match another principal, a missing authority or a corrupt one", () => {
    expect(scheduleCreateMatches(existing({ authority: testAuthority(TENANT_A, { actorId: "mallory" }) }), prepared())).toBe(false)
    expect(scheduleCreateMatches(existing({ authority: null }), prepared())).toBe(false)
    expect(scheduleCreateMatches(existing({ authority: { format: "framework.execution-authority", formatVersion: -1, corrupt: true } as never }), prepared())).toBe(false)
    expect(scheduleCreateMatches(existing({ authority: {} as never }), prepared())).toBe(false)
  })

  it("compares the same instant written two ways, and the occurrence count only downward", () => {
    const wanted = prepared({ schedule: schedule({ lifecycle: { effectiveFrom: "2026-04-01T00:00:00.000Z", remainingOccurrences: 5 } }) })
    expect(scheduleCreateMatches(existing({ lifecycle: { paused: false, effectiveFrom: "2026-04-01T02:00:00.000+02:00", remainingOccurrences: 5 } }, wanted), wanted)).toBe(true)
    expect(scheduleCreateMatches(existing({ lifecycle: { paused: false, effectiveFrom: "2026-04-01T00:00:00.000Z", remainingOccurrences: 2 } }, wanted), wanted)).toBe(true)
    expect(scheduleCreateMatches(existing({ lifecycle: { paused: false, effectiveFrom: "2026-04-01T00:00:00.000Z", remainingOccurrences: 6 } }, wanted), wanted)).toBe(false)
    expect(scheduleCreateMatches(existing({ lifecycle: { paused: false, effectiveFrom: "2026-04-01T00:00:00.000Z" } }, wanted), wanted)).toBe(false)
    const open = prepared()
    expect(scheduleCreateMatches(existing({ lifecycle: { paused: false, remainingOccurrences: 3 } }, open), open)).toBe(false)
  })

  it("names neither the existing definition nor its owner when it refuses", () => {
    const error = scheduleIdConflict("nightly")
    expect(error).toBeInstanceOf(ConflictError)
    expect(error.message).toMatch(/Fix:/)
    expect(JSON.stringify(error.details)).toBe('{"scheduleId":"nightly"}')
  })
})

describe("createScheduleFromOperation and disableScheduleFromOperation", () => {
  const instant = "2026-09-10T00:00:00.000Z"
  const provider = { dialect: "fixture", capabilities: { interactiveTransactions: false, atomicBatch: false, returningInsert: false, readSessions: false, jsonQueries: false, exactDecimal: false, persistentConnection: false }, repository: () => ({}) } as never
  function request(scope: JobExecutionScope, actorId = "u1"): RequestContext {
    const actor = { id: actorId, kind: "human", authentication: { kind: "authenticated", method: "session", authenticatedAt: instant } } as const
    const authority = {
      identity: { actor, subject: actor }, correlationId: "corr-1",
      grant: { grantId: "grant-1", source: { kind: "route", routeKey: "reports.schedule" }, target: { scope, scopeId: encodeExecutionScopeId(scope) }, purpose: "schedule", reason: "request", issuedAt: instant, policy: { policyKey: "p", policyVersion: 1, policyDigest: "d", evaluatedAt: instant, authorizationModel: "snapshot" }, delegationChain: [], impersonation: { kind: "none" } },
    }
    return freezeRequestContext({ requestId: "r1", correlationId: "corr-1", identity: authority.identity, scope, scopeId: encodeExecutionScopeId(scope), authority, route: { routeKey: "reports.schedule", definitionVersion: 1, operationKey: "reports.schedule" }, signal: new AbortController().signal } as never, new Date("2026-09-10T01:00:00.000Z"))
  }
  function operation(scope: JobExecutionScope, options: { request?: boolean; actorId?: string } = {}) {
    const environment = createOperationContext({ persistence: provider, runtimeCapabilities: { deferredExecution: true, cache: false }, ...(options.request === false ? {} : { request: request(scope, options.actorId) }) })
    const run = createOperationRunContext(environment, { operationId: "op-77" })
    const actor = { id: options.actorId ?? "u1", kind: "human", authentication: { kind: "authenticated", method: "session", authenticatedAt: instant } } as const
    return createMutationOperationContext(run, undefined, createUnrestrictedMutationPlan({ identity: { actor, subject: actor }, scope, writableFields: new Set(["a"]) }))
  }
  const definition = (over: Partial<JobDefinition> = {}): JobDefinition => ({
    type: "report.build", version: 1, scope: "tenant", maxAttempts: 1, retryDelayMs: 0, retryBackoffMultiplier: 1,
    decodePayload: (input) => { if (typeof (input as { a?: unknown }).a !== "number") throw new Error("a must be a number"); return input as Record<string, unknown> },
    execute: async () => ({ success: true }), ...over,
  })
  function jobs(...definitions: JobDefinition[]) { const registry = createJobRegistry(); for (const d of definitions) registry.register(d); return registry }

  function recorder() {
    const calls: CreateScheduleArgs[] = []
    const disables: Array<Parameters<ScheduleWriteStore["disableSchedule"]>[0]> = []
    const store: ScheduleWriteStore = {
      createSchedule: async (call): Promise<CreateScheduleResult> => { calls.push(call); return { created: true, schedule: existing({}, prepareScheduleCreate(call)) } },
      getSchedule: async () => null,
      disableSchedule: async (call) => { disables.push(call); return true },
    }
    return { store, calls, disables }
  }
  const input = { id: "nightly", jobType: "report.build", jobVersion: 1, payload: { a: 1 }, cronExpression: "0 3 * * *" }

  it("issues the authority from the operation's request and derives scope and requester from it", async () => {
    const { store, calls } = recorder()
    const result = await createScheduleFromOperation({ operation: operation(TENANT_A), store, jobs: jobs(definition()), schedule: input })
    expect(result.created).toBe(true)
    const call = calls[0]!
    expect(call.schedule.executionScope).toEqual(TENANT_A)
    expect(call.requester).toEqual({ scope: "tenant", tenantId: "a", actorId: "u1" })
    expect(call.authority.provenance.actor.id).toBe("u1")
    expect(call.authority.causation).toEqual({ kind: "operation", operationId: "op-77", operationKey: "reports.schedule" })
    expect(call.authority.basis).toMatchObject({ kind: "authorization-plan", action: "unrestricted-mutation" })
    expect(call.authority.definitionVersion).toBe(1)
    expect(call.authority.definitionVersionRule).toBe("exact")
    expect(call.now).toBeInstanceOf(Date)
  })

  it("passes the version rule and revalidation through", async () => {
    const { store, calls } = recorder()
    await createScheduleFromOperation({ operation: operation(TENANT_A), store, jobs: jobs(definition()), schedule: input, definitionVersionRule: "at-least", revalidation: { kind: "revalidate-on-run", method: "identity-active" } })
    expect(calls[0]!.authority).toMatchObject({ definitionVersionRule: "at-least", revalidation: { kind: "revalidate-on-run", method: "identity-active" } })
  })

  it("lets a platform operation narrow to a tenant, and never widen", async () => {
    const platform: JobExecutionScope = { kind: "platform", platformKey: "default" }
    const { store, calls } = recorder()
    await createScheduleFromOperation({ operation: operation(platform), store, jobs: jobs(definition()), schedule: input, scope: TENANT_A })
    expect(calls[0]!.schedule.executionScope).toEqual(TENANT_A)
    expect(calls[0]!.requester).toEqual({ scope: "tenant", tenantId: "a", actorId: "u1" })
    await expect(createScheduleFromOperation({ operation: operation(TENANT_A), store, jobs: jobs(definition()), schedule: input, scope: TENANT_B })).rejects.toThrow(/widen/)
    await expect(createScheduleFromOperation({ operation: operation(TENANT_A), store, jobs: jobs(definition({ scope: "platform" })), schedule: input, scope: platform })).rejects.toThrow()
    expect(calls).toHaveLength(1)
  })

  it("creates a platform schedule for a platform operation and a system schedule for a system one", async () => {
    const system: JobExecutionScope = { kind: "system", systemKey: "framework" }
    const platform: JobExecutionScope = { kind: "platform", platformKey: "default" }
    const { store, calls } = recorder()
    await createScheduleFromOperation({ operation: operation(platform), store, jobs: jobs(definition({ scope: "platform" })), schedule: input })
    await createScheduleFromOperation({ operation: operation(system), store, jobs: jobs(definition({ scope: "system" })), schedule: input })
    expect(calls.map((call) => call.requester)).toEqual([{ scope: "platform", actorId: "u1" }, { scope: "system" }])
  })

  it("refuses a job definition that is unknown, at another version or for another scope, and a payload it does not accept", async () => {
    const { store, calls } = recorder()
    const run = (schedule: object, registry = jobs(definition())) => createScheduleFromOperation({ operation: operation(TENANT_A), store, jobs: registry, schedule: { ...input, ...schedule } })
    await expect(run({ jobType: "nope" })).rejects.toBeInstanceOf(JobDefinitionUnavailableError)
    await expect(run({ jobVersion: 2 })).rejects.toThrow(/report\.build@2 is registered/)
    await expect(run({}, jobs(definition({ scope: "platform" })))).rejects.toThrow(/scope/i)
    await expect(run({ payload: { a: "x" } })).rejects.toThrow(/not accepted by job report\.build@1 \(a must be a number\)/)
    await expect(run({ jobType: 7 })).rejects.toBeInstanceOf(JobDefinitionUnavailableError)
    expect(calls).toHaveLength(0)
  })

  it("refuses an operation without a request: there is no ambient fallback", async () => {
    const { store, calls } = recorder()
    await expect(createScheduleFromOperation({ operation: operation(TENANT_A, { request: false }), store, jobs: jobs(definition()), schedule: input })).rejects.toThrow(/request context/)
    await expect(disableScheduleFromOperation({ operation: operation(TENANT_A, { request: false }), store, scheduleId: "nightly" })).rejects.toThrow(/request context/)
    expect(calls).toHaveLength(0)
  })

  it("refuses a missing schedule and a bad job version before touching the store", async () => {
    const { store, calls } = recorder()
    await expect(createScheduleFromOperation({ operation: operation(TENANT_A), store, jobs: jobs(definition()), schedule: undefined as never })).rejects.toThrow(/no schedule/)
    await expect(createScheduleFromOperation({ operation: operation(TENANT_A), store, jobs: jobs(definition()), schedule: { ...input, jobVersion: 0 } })).rejects.toThrow(/jobVersion/)
    expect(calls).toHaveLength(0)
  })

  it("does not let the caller choose the requester: a store call carries the operation's identity only", async () => {
    const { store, calls } = recorder()
    // Extra fields a caller might add to impersonate are not read.
    await createScheduleFromOperation({ operation: operation(TENANT_A, { actorId: "alice" }), store, jobs: jobs(definition()), schedule: { ...input, requester: { scope: "system" }, authority: testAuthority(TENANT_A, { actorId: "bob" }), executionScope: TENANT_B } as never })
    expect(calls[0]!.requester).toEqual({ scope: "tenant", tenantId: "a", actorId: "alice" })
    expect(calls[0]!.authority.provenance.actor.id).toBe("alice")
    expect(calls[0]!.schedule.executionScope).toEqual(TENANT_A)
  })

  it("disables as the operation's own identity and scope", async () => {
    const { store, disables } = recorder()
    expect(await disableScheduleFromOperation({ operation: operation(TENANT_A), store, scheduleId: "nightly" })).toBe(true)
    expect(disables[0]).toEqual({ scheduleId: "nightly", requester: { scope: "tenant", tenantId: "a", actorId: "u1" } })
    const platform: JobExecutionScope = { kind: "platform", platformKey: "default" }
    await disableScheduleFromOperation({ operation: operation(platform), store, scheduleId: "x", scope: TENANT_B })
    expect(disables[1]!.requester).toEqual({ scope: "tenant", tenantId: "b", actorId: "u1" })
    await expect(disableScheduleFromOperation({ operation: operation(TENANT_A), store, scheduleId: "x", scope: TENANT_B })).rejects.toThrow(/widen/)
    expect(disables).toHaveLength(2)
  })

  it("forwards the io context", async () => {
    const { store, calls, disables } = recorder()
    const io = { signal: new AbortController().signal }
    await createScheduleFromOperation({ operation: operation(TENANT_A), store, jobs: jobs(definition()), schedule: input, io })
    await disableScheduleFromOperation({ operation: operation(TENANT_A), store, scheduleId: "x", io })
    expect(calls[0]!.io).toBe(io)
    expect(disables[0]!.io).toBe(io)
  })
})
