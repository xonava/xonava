import { ConflictError, TenantScopeViolationError, ValidationError } from "../domain/errors"
import { executionScopesEqual, validateExecutionScope } from "../domain/executionScope"
import type { IoContext } from "../operation/deadline"
import type { MutationOperationContext } from "../operation/operationContext"
import { canonicalJsonString } from "../serialization/canonicalJson"
import type { DurableExecutionAuthorityV1, ExecutionAuthorityDefinitionVersionRule, ExecutionAuthorityRevalidation } from "../security/durableExecutionAuthority"
import { JobDefinitionUnavailableError, type JobRegistry } from "./jobRegistry"
import { calculateNextRun } from "./scheduleCalculator"
import { MAX_STORED_SCHEDULE_PAYLOAD_BYTES } from "./scheduleDispatcher"
import { compileScheduleLifecycle, type ScheduleLifecycle } from "./scheduleLifecycle"
import {
  assertDurableIdentifier, assertJobScopeCanEnqueue, assertJobScopeMatches, assertRequesterCanEnqueueScope, encodeScheduleAuthority,
  type JobExecutionScope, type JobRequester, type JobScope, type MisfirePolicy, type OverlapPolicy, type ScheduleScope,
} from "./types"

/** Column capacities of the reference schedule tables. */
const MAX_SCHEDULE_ID_BYTES = 100
const MAX_SCHEDULE_JOB_TYPE_BYTES = 100
const MAX_SCHEDULE_CRON_BYTES = 100
const MAX_SCHEDULE_TIMEZONE_BYTES = 100
const MAX_SCHEDULE_OWNER_BYTES = 100
const MAX_SCHEDULE_CALENDAR_KEY_BYTES = 100
const MAX_SCHEDULE_DESCRIPTION_BYTES = 255

const OVERLAP_POLICIES: readonly OverlapPolicy["type"][] = ["allow", "skip", "queue"]
const MISFIRE_POLICIES: readonly MisfirePolicy["type"][] = ["skip", "fire_now", "queue_all"]

/**
 * What the caller chooses when it creates a schedule. The scope, the identity and the authority are not chosen here: they come
 * from the operation that creates it (see `createScheduleFromOperation`).
 */
export interface NewScheduleInput {
  /**
   * The schedule's stable identifier and its idempotency key: creating the same id again with the same definition by the same
   * principal returns the existing schedule (`created: false`); any other difference is a `ConflictError`. Ids are unique across
   * every scope, so include the tenant in an id that other tenants could also choose.
   */
  readonly id: string
  readonly jobType: string
  /** The job definition version each occurrence runs; also the definition version the schedule's authority is issued for. */
  readonly jobVersion: number
  readonly payload: Record<string, unknown>
  /** Five-field cron expression, checked by the same parser the dispatcher uses. */
  readonly cronExpression: string
  /** An IANA time zone; default `UTC`. */
  readonly timezone?: string
  /** Default `allow`. */
  readonly overlapPolicy?: OverlapPolicy
  /** Default `fire_now`. */
  readonly misfirePolicy?: MisfirePolicy
  /** Effective window, remaining occurrences, owner and the like. A schedule is always created enabled. */
  readonly lifecycle?: Partial<ScheduleLifecycle>
}

export interface NewSchedule extends NewScheduleInput {
  readonly executionScope: JobExecutionScope
}

export interface CreateScheduleArgs {
  /** Who creates it, checked against the scope exactly as for `JobStore.enqueue`, and against the authority's actor. */
  readonly requester: JobRequester
  readonly schedule: NewSchedule
  /**
   * The authority every occurrence runs under, captured from the creating operation (`MutationOperationContext.captureExecutionAuthority`)
   * for the schedule's exact scope and `jobVersion`. Required: a schedule without authority is never created.
   */
  readonly authority: DurableExecutionAuthorityV1
  /** The time the first occurrence is searched from; default the current time. */
  readonly now?: Date
  readonly io?: IoContext
}

export interface StoredSchedule {
  readonly scheduleId: string
  readonly executionScope: JobExecutionScope
  readonly scope: ScheduleScope
  readonly tenantId: string | null
  readonly jobType: string
  readonly jobVersion: number
  /** The payload as stored: canonical JSON text. */
  readonly payload: string
  readonly cronExpression: string
  readonly timezone: string
  readonly enabled: boolean
  readonly overlapPolicy: OverlapPolicy
  readonly misfirePolicy: MisfirePolicy
  readonly nextRunAt: Date | null
  readonly lastRunAt: Date | null
  readonly lastStatus: string | null
  readonly lifecycle: ScheduleLifecycle
  /** Null for a schedule written before 0.4.3 (it is never run); a corrupt stored value is an invalid marker, as on a claim. */
  readonly authority: DurableExecutionAuthorityV1 | null
}

export interface CreateScheduleResult {
  /** False when the id already existed with the same definition and principal. */
  readonly created: boolean
  readonly schedule: StoredSchedule
}

export interface GetScheduleArgs {
  readonly scheduleId: string
  /** A schedule outside the requester's scope reads as absent. */
  readonly requester: JobRequester
  readonly io?: IoContext
}

export interface DisableScheduleArgs {
  readonly scheduleId: string
  readonly requester: JobRequester
  readonly io?: IoContext
}

/**
 * The write surface of a schedule store: create, read and disable. Stores implement it next to `ScheduleStore`. The create path is
 * the only framework way to put a schedule in the table; it persists the authority the caller captured and nothing else.
 */
export interface ScheduleWriteStore {
  /**
   * Creates the schedule, or returns the existing one when the id exists with the same definition and the same principal. Always runs
   * `prepareScheduleCreate` first, so a store never persists what the framework validation refuses.
   */
  createSchedule(args: CreateScheduleArgs): Promise<CreateScheduleResult>
  getSchedule(args: GetScheduleArgs): Promise<StoredSchedule | null>
  /**
   * Stops a schedule from being claimed. Returns true when the schedule exists in the requester's scope and is disabled afterwards
   * (also when it already was), false otherwise. A claim already in flight finishes its occurrence. There is no enable: re-enabling
   * would run the stored authority of its first creator under another principal's say-so, so a stopped schedule is replaced by creating a new one.
   */
  disableSchedule(args: DisableScheduleArgs): Promise<boolean>
}

/** A schedule create call after every check that needs no database: what a store inserts. */
export interface PreparedSchedule {
  readonly id: string
  readonly executionScope: JobExecutionScope
  readonly scope: JobScope
  readonly tenantId: string | null
  readonly jobType: string
  readonly jobVersion: number
  /** Canonical JSON text. */
  readonly payload: string
  readonly cronExpression: string
  readonly timezone: string
  readonly overlapPolicy: OverlapPolicy
  readonly misfirePolicy: MisfirePolicy
  readonly lifecycle: ScheduleLifecycle
  readonly nextRunAt: Date
  /** The issued authority and its canonical JSON for the `authority` column. */
  readonly authority: DurableExecutionAuthorityV1
  readonly authorityJson: string
}

function refuse(message: string, cause?: unknown): ValidationError {
  return new ValidationError(`Schedule refused: ${message}`, cause === undefined ? undefined : { cause })
}

function assertText(value: unknown, label: string, maxBytes: number): asserts value is string {
  if (typeof value !== "string" || value.trim().length === 0) throw refuse(`${label} must be a non-empty string. Fix: pass ${label}.`)
  assertDurableIdentifier(value, `Schedule ${label}`, maxBytes)
}

function causeOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/**
 * Every check a schedule create makes before the database, shared by all stores so none validates differently: the requester and
 * its scope (as for job enqueue), the authority (required, issued by core, for this scope and job version, held by the requester's
 * actor), the identifiers, the payload, the cron expression and time zone (the dispatcher's own parser and calendar, so a schedule
 * that is accepted has a first occurrence), the policies and the lifecycle.
 */
export function prepareScheduleCreate(args: CreateScheduleArgs): PreparedSchedule {
  const schedule = args.schedule
  if (typeof schedule !== "object" || schedule === null) throw refuse("no schedule was given. Fix: pass the schedule definition.")
  const executionScope = validateExecutionScope(schedule.executionScope)
  if (executionScope.kind === "application") throw new TenantScopeViolationError("Schedule refused: an application scope cannot own a schedule. Fix: create the schedule in a tenant, platform or system scope.")
  const scope: JobScope = executionScope.kind
  const tenantId = executionScope.kind === "tenant" ? executionScope.tenantId : null
  assertRequesterCanEnqueueScope(args.requester, scope, tenantId)
  assertJobScopeCanEnqueue(scope, tenantId)

  if (args.authority === undefined || args.authority === null) throw refuse("it has no authority, so its jobs could not run. Fix: capture the authority from the creating operation (captureExecutionAuthority) and pass it.")
  assertText(schedule.id, "id", MAX_SCHEDULE_ID_BYTES)
  assertText(schedule.jobType, "jobType", MAX_SCHEDULE_JOB_TYPE_BYTES)
  if (!Number.isSafeInteger(schedule.jobVersion) || schedule.jobVersion < 1) throw refuse("jobVersion must be a positive integer.")
  // The authority gate shared with job enqueue: issued by core, for this exact scope and definition version.
  const authorityJson = encodeScheduleAuthority(args.authority, { executionScope, jobVersion: schedule.jobVersion })
  if (authorityJson === null) throw refuse("it has no authority.")
  if ((args.requester.scope === "tenant" || args.requester.scope === "platform") && args.requester.actorId !== args.authority.provenance.actor.id) {
    throw new TenantScopeViolationError("Schedule refused: its authority belongs to another actor than the requester, so it would run as someone else. Fix: create the schedule with the authority captured from the requester's own operation", { requesterActorId: args.requester.actorId })
  }

  const payloadValue = schedule.payload as unknown
  if (typeof payloadValue !== "object" || payloadValue === null || Array.isArray(payloadValue)) throw refuse("payload must be a JSON object.")
  let payload: string
  try { payload = canonicalJsonString(payloadValue) } catch (error) { throw refuse(`payload is not durable JSON (${causeOf(error)}).`, error) }
  if (new TextEncoder().encode(payload).byteLength > MAX_STORED_SCHEDULE_PAYLOAD_BYTES) throw refuse(`payload exceeds the maximum of ${MAX_STORED_SCHEDULE_PAYLOAD_BYTES} bytes.`)

  assertText(schedule.cronExpression, "cronExpression", MAX_SCHEDULE_CRON_BYTES)
  const timezone = schedule.timezone ?? "UTC"
  assertText(timezone, "timezone", MAX_SCHEDULE_TIMEZONE_BYTES)
  const now = args.now ?? new Date()
  if (!(now instanceof Date) || !Number.isFinite(now.getTime())) throw refuse("the creation time is not a valid date.")
  let nextRunAt: Date | null
  try { nextRunAt = calculateNextRun(schedule.cronExpression, now, timezone) } catch (error) {
    throw refuse(`its cron expression or time zone is invalid (${causeOf(error)}). Fix: use a five-field cron expression and an IANA time zone such as "Europe/Berlin".`, error)
  }
  if (nextRunAt === null) throw refuse("its cron expression has no future occurrence, so it would never fire. Fix: use an expression that matches a date in the future.")

  const overlapPolicy = schedule.overlapPolicy ?? { type: "allow" }
  if (typeof overlapPolicy !== "object" || overlapPolicy === null || !OVERLAP_POLICIES.includes(overlapPolicy.type)) throw refuse(`overlapPolicy.type must be one of ${OVERLAP_POLICIES.join(", ")}.`)
  const misfirePolicy = schedule.misfirePolicy ?? { type: "fire_now" }
  if (typeof misfirePolicy !== "object" || misfirePolicy === null || !MISFIRE_POLICIES.includes(misfirePolicy.type)) throw refuse(`misfirePolicy.type must be one of ${MISFIRE_POLICIES.join(", ")}.`)

  let lifecycle: ScheduleLifecycle
  try { lifecycle = compileScheduleLifecycle(schedule.lifecycle ?? {}) } catch (error) { throw refuse(causeOf(error), error) }
  if (typeof lifecycle.paused !== "boolean") throw refuse("lifecycle.paused must be a boolean.")
  if (lifecycle.owner !== undefined) assertText(lifecycle.owner, "lifecycle.owner", MAX_SCHEDULE_OWNER_BYTES)
  if (lifecycle.calendarExclusionKey !== undefined) assertText(lifecycle.calendarExclusionKey, "lifecycle.calendarExclusionKey", MAX_SCHEDULE_CALENDAR_KEY_BYTES)
  if (lifecycle.description !== undefined) assertText(lifecycle.description, "lifecycle.description", MAX_SCHEDULE_DESCRIPTION_BYTES)

  return Object.freeze({
    id: schedule.id, executionScope, scope, tenantId, jobType: schedule.jobType, jobVersion: schedule.jobVersion, payload, cronExpression: schedule.cronExpression,
    timezone, overlapPolicy: { type: overlapPolicy.type }, misfirePolicy: { type: misfirePolicy.type }, lifecycle, nextRunAt, authority: args.authority, authorityJson,
  })
}

function sameInstant(left: string | undefined, right: string | undefined): boolean {
  return left === undefined || right === undefined ? left === right : Date.parse(left) === Date.parse(right)
}

/**
 * Whether an existing row is the same create request: the same scope, job, canonical payload, cadence, policies and lifecycle, created by
 * the same actor and subject. Runtime state does not count (`enabled`, the occurrences already consumed, the next run), so a replay after
 * the schedule ran or was disabled still finds it. Anything else is a conflict, never an overwrite.
 */
export function scheduleCreateMatches(existing: StoredSchedule, prepared: PreparedSchedule): boolean {
  const authority = existing.authority
  if (authority === null || (authority as { corrupt?: boolean }).corrupt === true || authority.provenance === undefined) return false
  if (authority.provenance.actor.id !== prepared.authority.provenance.actor.id || authority.provenance.subject.id !== prepared.authority.provenance.subject.id) return false
  if (!executionScopesEqual(existing.executionScope, prepared.executionScope)) return false
  if (existing.jobType !== prepared.jobType || existing.jobVersion !== prepared.jobVersion) return false
  let payload: string
  try { payload = canonicalJsonString(JSON.parse(existing.payload)) } catch { return false }
  if (payload !== prepared.payload) return false
  if (existing.cronExpression !== prepared.cronExpression || existing.timezone !== prepared.timezone) return false
  if (existing.overlapPolicy.type !== prepared.overlapPolicy.type || existing.misfirePolicy.type !== prepared.misfirePolicy.type) return false
  const stored = existing.lifecycle
  const wanted = prepared.lifecycle
  if (stored.paused !== wanted.paused || stored.owner !== wanted.owner || stored.description !== wanted.description || stored.calendarExclusionKey !== wanted.calendarExclusionKey) return false
  if (!sameInstant(stored.effectiveFrom, wanted.effectiveFrom) || !sameInstant(stored.effectiveUntil, wanted.effectiveUntil)) return false
  // Occurrences are consumed as the schedule runs: a stored count at or below the requested one is the same request, further along.
  if (wanted.remainingOccurrences === undefined || stored.remainingOccurrences === undefined) return stored.remainingOccurrences === wanted.remainingOccurrences
  return stored.remainingOccurrences <= wanted.remainingOccurrences
}

/** The refusal for an id that exists as a different schedule, or as another principal's. It names neither (the existing row is not the caller's to see). */
export function scheduleIdConflict(scheduleId: string): ConflictError {
  return new ConflictError("Schedule refused: the id is already taken by a schedule with a different definition or owner. Fix: choose another id, or repeat the exact original request.", { scheduleId })
}

/** The requester a schedule operation acts as: the identity and scope of the authority core issued for it, never a caller's claim. */
function requesterOf(authority: DurableExecutionAuthorityV1): JobRequester {
  const scope = authority.scope
  const actorId = authority.provenance.actor.id
  if (scope.kind === "tenant") return { scope: "tenant", tenantId: scope.tenantId, actorId }
  if (scope.kind === "platform") return { scope: "platform", actorId }
  if (scope.kind === "system") return { scope: "system" }
  throw new TenantScopeViolationError("Schedule refused: an application scope cannot own a schedule. Fix: run the operation in a tenant, platform or system scope.")
}

/** What a schedule operation needs from the running operation: the same context a job enqueue or workflow start captures authority from. */
export type ScheduleOperationContext = Pick<MutationOperationContext, "captureExecutionAuthority" | "services">

export interface CreateScheduleFromOperationArgs {
  /** The running operation (the `operation` of `execute` or `prepare`). Its request, authorization plan and clock are the source of everything the schedule runs under. */
  readonly operation: ScheduleOperationContext
  readonly store: ScheduleWriteStore
  /** The job definitions this application knows. A schedule for a job type or version that is not registered is refused. */
  readonly jobs: Pick<JobRegistry, "get" | "list">
  readonly schedule: NewScheduleInput
  /** Default: the request scope. May only narrow it (a platform or system operation may create a tenant schedule). */
  readonly scope?: Parameters<MutationOperationContext["captureExecutionAuthority"]>[0]["scope"]
  /** Default `exact`: a newer job definition does not run this schedule's jobs. */
  readonly definitionVersionRule?: ExecutionAuthorityDefinitionVersionRule
  /** Default `{ kind: "none" }`. */
  readonly revalidation?: ExecutionAuthorityRevalidation
  readonly io?: IoContext
}

/**
 * Creates a schedule from a trusted operation. The operation's context issues the authority (identity, scope, causation, authorization
 * plan as basis, the job version as definition version, exactly like `captureExecutionAuthority` for a job or a workflow), the schedule's
 * scope is that authority's scope, and the requester is derived from it: the caller chooses none of them. The job definition must be
 * registered at the given version and in the schedule's scope, and its payload decoder must accept the payload. The store then validates
 * again, persists the authority with the schedule and creates it idempotently by id.
 *
 * Authorize it like any mutation: run it inside an operation whose authorizer allows the action; an operation with no request context
 * cannot capture authority and so cannot create a schedule.
 */
export async function createScheduleFromOperation(args: CreateScheduleFromOperationArgs): Promise<CreateScheduleResult> {
  const input = args.schedule
  if (typeof input !== "object" || input === null) throw refuse("no schedule was given. Fix: pass the schedule definition.")
  if (!Number.isSafeInteger(input.jobVersion) || input.jobVersion < 1) throw refuse("jobVersion must be a positive integer.")
  const authority = args.operation.captureExecutionAuthority({
    definitionVersion: input.jobVersion,
    ...(args.definitionVersionRule !== undefined ? { definitionVersionRule: args.definitionVersionRule } : {}),
    ...(args.revalidation !== undefined ? { revalidation: args.revalidation } : {}),
    ...(args.scope !== undefined ? { scope: args.scope } : {}),
  })
  const executionScope = authority.scope
  if (executionScope.kind === "application") throw new TenantScopeViolationError("Schedule refused: an application scope cannot own a schedule. Fix: run the operation in a tenant, platform or system scope.")
  const definition = typeof input.jobType === "string" ? args.jobs.get(input.jobType, input.jobVersion) : undefined
  if (definition === undefined) {
    throw new JobDefinitionUnavailableError(`Schedule refused: no job definition ${String(input.jobType)}@${String(input.jobVersion)} is registered, so its jobs could never run. Fix: register the job definition, or schedule a registered type and version.`)
  }
  assertJobScopeMatches(executionScope, definition.scope)
  try { definition.decodePayload(input.payload) } catch (error) { throw refuse(`its payload is not accepted by job ${definition.type}@${definition.version} (${causeOf(error)}).`, error) }
  const requester = requesterOf(authority)
  return args.store.createSchedule({
    requester, schedule: { ...input, executionScope }, authority, now: args.operation.services.clock.now(),
    ...(args.io !== undefined ? { io: args.io } : {}),
  })
}

export interface DisableScheduleFromOperationArgs {
  readonly operation: ScheduleOperationContext
  readonly store: ScheduleWriteStore
  readonly scheduleId: string
  /** Default: the request scope; a platform or system operation may name a tenant. */
  readonly scope?: CreateScheduleFromOperationArgs["scope"]
  readonly io?: IoContext
}

/**
 * Disables a schedule from a trusted operation. The requester is derived from an authority the operation captures (so it needs a live
 * request grant, the same bar as creating) and the store only reaches schedules of that scope. Returns false when there is no such
 * schedule in that scope.
 */
export async function disableScheduleFromOperation(args: DisableScheduleFromOperationArgs): Promise<boolean> {
  // The authority is not stored: capturing it applies the narrowing rule and the live-grant check, so a scope and an identity are never taken from the caller.
  const authority = args.operation.captureExecutionAuthority({ definitionVersion: 1, ...(args.scope !== undefined ? { scope: args.scope } : {}) })
  return args.store.disableSchedule({ scheduleId: args.scheduleId, requester: requesterOf(authority), ...(args.io !== undefined ? { io: args.io } : {}) })
}
