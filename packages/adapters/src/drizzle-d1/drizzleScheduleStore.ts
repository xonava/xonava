import { explainMissingDomain } from "../drizzle-shared/missingDomain"
import { withSchemaGuard, type SchemaGuard } from "@xonava/core/bootstrap"
import { d1ClaimTokens } from "./d1ClaimTokens"
import { and, asc, eq, gt, isNotNull, isNull, lte, or, sql, type AnyColumn } from "drizzle-orm"
import { uuidv7 } from "uuidv7"
import type { AnySQLiteTable } from "drizzle-orm/sqlite-core"
import { ConfigurationError, createFencingToken, fencingResource } from "@xonava/core/domain"
import { coveringFence } from "../drizzle-shared/fencing"
import type { CreateScheduleArgs, CreateScheduleResult, DisableScheduleArgs, GetScheduleArgs, ScheduleWriteStore, StoredSchedule, ScheduleStore, ScheduleQuarantineAdmin, RenewScheduleLeaseArgs, FencedScheduleClaim, FencedAdvanceScheduleArgs, FencedReleaseScheduleArgs } from "@xonava/core/execution"
import type { ClaimDueSchedulesArgs, ScheduleClaim, OverlapPolicy, MisfirePolicy } from "@xonava/core/execution"
import { assertDurableIdentifier, prepareScheduleCreate, requesterJobScope, requesterTenantId, scheduleOccurrencesConsumed } from "@xonava/core/execution"
import { isUniqueViolation, normalizeDrizzleError } from "../drizzle-shared/errors"
import { decodeStoredSchedule, normalizeDrizzleScheduleRow, replayScheduleCreate, scheduleInsertValues } from "../drizzle-shared/scheduleRecord"
import type { DrizzleColumnMap } from "../drizzle-shared/predicateCompiler"
import type { DrizzleSessionLike } from "./drizzleRepository"
import { d1ColumnInputValue, d1CurrentEpochMilliseconds, d1EpochMillisecondsAfter, getAffectedRows } from "./d1Utils"
import { decodeScheduleScope, INVALID_SCOPE_QUARANTINE, isInvalidScheduleScope, reportScheduleQuarantine } from "../drizzle-shared/scheduleQuarantine"
import { readStoredAuthority } from "../drizzle-shared/executionAuthority"
import { FAILURE_COUNT_INCREMENT_CEILING, readScheduleFailureCount } from "../drizzle-shared/scheduleFailureCount"

export interface DrizzleScheduleStoreConfig {
  schedulesTable: AnySQLiteTable
  /** `quarantinedAt` and `quarantineReason` are required (the migrations `0011` add them); a map without them fails at construction. */
  columnMap: { schedules: DrizzleColumnMap & Record<"quarantinedAt" | "quarantineReason", AnyColumn> }
  resolveTenantTimezones?: (db: DrizzleSessionLike, tenantIds: string[], platformTimezone: string) => Promise<Map<string, string>>
  /**
   * A schema guard (for example `createD1SchemaGuard(...)`). Every method awaits it before it runs, so the first operation checks the
   * schema and a failed check fails closed until the schema is fixed; a passed check adds no query. Without it the store never checks.
   */
  schemaGuard?: SchemaGuard
}

const PLATFORM_TZ_FALLBACK = "UTC"

function toScheduleClaim(row: Record<string, unknown>): ScheduleClaim {
  const tenantId = (row.tenantId as string) ?? null
  const { scope, executionScope } = decodeScheduleScope(row.id, row.scope, tenantId, row.scopeKey)
  return {
    scheduleId: row.id as string, scope, executionScope, jobType: row.jobType as string,
    jobVersion: row.jobVersion as number, tenantId, payload: row.payload as string,
    cronExpression: row.cronExpression as string, timezone: row.timezone as string,
    overlapPolicy: { type: (row.overlapPolicy as string) ?? "allow" } as OverlapPolicy,
    misfirePolicy: { type: (row.misfirePolicy as string) ?? "fire_now" } as MisfirePolicy,
    nextRunAt: new Date(row.nextRunAt as number), lastRunAt: row.lastRunAt ? new Date(row.lastRunAt as number) : null,
    lastStatus: (row.lastStatus as string) ?? null, consecutiveFailures: readScheduleFailureCount(row.id, row.failureCount), authority: readStoredAuthority(row.authority),
    lifecycle: { paused: Boolean(row.paused), ...(row.effectiveFrom ? { effectiveFrom: new Date(row.effectiveFrom as number).toISOString() } : {}), ...(row.effectiveUntil ? { effectiveUntil: new Date(row.effectiveUntil as number).toISOString() } : {}), ...(row.remainingOccurrences === null || row.remainingOccurrences === undefined ? {} : { remainingOccurrences: Number(row.remainingOccurrences) }), ...(row.calendarExclusionKey ? { calendarExclusionKey: row.calendarExclusionKey as string } : {}), ...(row.owner ? { owner: row.owner as string } : {}), ...(row.description ? { description: row.description as string } : {}) },
  }
}

export class DrizzleScheduleStore implements ScheduleStore, ScheduleQuarantineAdmin, ScheduleWriteStore {
  private static readonly REQUIRED_SCHEDULE_COLUMNS = [
    "id", "jobType", "jobVersion", "tenantId", "scope", "payload", "cronExpression", "timezone",
    "enabled", "overlapPolicy", "misfirePolicy", "nextRunAt", "lastRunAt", "lastStatus",
    "lastError", "leaseOwner", "leaseExpiresAt", "claimToken", "failureCount",
    "quarantinedAt", "quarantineReason",
  ] as const

  constructor(private readonly db: DrizzleSessionLike, private readonly config: DrizzleScheduleStoreConfig, private readonly platformTimezone = PLATFORM_TZ_FALLBACK) {
    const schedules = config.columnMap.schedules
    for (const column of DrizzleScheduleStore.REQUIRED_SCHEDULE_COLUMNS) {
      if (!schedules[column]) {
        throw new ConfigurationError(`Schedule store is missing the required '${column}' column in its column map, so schedules could not be stored. Fix: map '${column}' to a table column (see the reference schema).`)
      }
    }
  }

  async claimDueSchedules(args: ClaimDueSchedulesArgs): Promise<FencedScheduleClaim[]> {
    assertDurableIdentifier(args.workerId, "workerId", 100)
    // Same guard as the job stores: a non-positive or non-integer limit claims nothing (D1 would read LIMIT -1 as unbounded),
    // and a lease duration that is not a finite, non-negative number would bind NULL / NaN into the lease expiry (0 stays valid: an already-expired claim).
    if (!Number.isSafeInteger(args.limit) || args.limit <= 0 || !Number.isFinite(args.leaseDurationMs) || args.leaseDurationMs < 0) return []
    const schedules = this.config.columnMap.schedules
    const now = args.now ?? new Date()
    const leaseExpiresAt = d1EpochMillisecondsAfter(args.leaseDurationMs)
    const lifecycleConditions = [
      // A quarantined schedule is never claimed until an operator clears it.
      isNull(schedules.quarantinedAt),
      ...(schedules.paused ? [eq(schedules.paused, false)] : []),
      ...(schedules.effectiveFrom ? [or(isNull(schedules.effectiveFrom), lte(schedules.effectiveFrom, now))!] : []),
      ...(schedules.effectiveUntil ? [or(isNull(schedules.effectiveUntil), gt(schedules.effectiveUntil, now))!] : []),
      ...(schedules.remainingOccurrences ? [or(isNull(schedules.remainingOccurrences), gt(schedules.remainingOccurrences, 0))!] : []),
    ]
    // A failed schedule backs off: its lease expiry holds the earliest retry time.
    const notBackingOff = or(sql`COALESCE(${schedules.lastStatus!}, '') <> 'failed'`, isNull(schedules.leaseExpiresAt!), lte(schedules.leaseExpiresAt!, d1ColumnInputValue(schedules.leaseExpiresAt!, now)))!
    // A schedule held by a live claim is not claimable. This belongs in the candidate scan as well as the conditional
    // update: otherwise held schedules (which sort first) use up the claim limit and starve the rest.
    const leaseFree = or(
      sql`(${schedules.lastStatus!} IS NULL OR ${schedules.lastStatus!} != 'running')`,
      sql`${schedules.leaseExpiresAt!} IS NULL`,
      lte(schedules.leaseExpiresAt!, d1CurrentEpochMilliseconds()),
    )!
    const selection: Record<string, unknown> = {
       id: schedules.id!, scope: schedules.scope!, jobType: schedules.jobType!, jobVersion: schedules.jobVersion!, tenantId: schedules.tenantId!,
      payload: schedules.payload!, cronExpression: schedules.cronExpression!, timezone: schedules.timezone!,
      overlapPolicy: schedules.overlapPolicy!, misfirePolicy: schedules.misfirePolicy!, nextRunAt: schedules.nextRunAt!,
      lastRunAt: schedules.lastRunAt!, lastStatus: schedules.lastStatus!,
    }
    for (const key of ["paused", "effectiveFrom", "effectiveUntil", "remainingOccurrences", "calendarExclusionKey", "owner", "description"] as const) if (schedules[key]) selection[key] = schedules[key]
    const eligible = await this.db.select(selection).from(this.config.schedulesTable).where(and(eq(schedules.enabled!, true), lte(schedules.nextRunAt!, now), ...lifecycleConditions, notBackingOff, leaseFree))
      .orderBy(sql`${asc(schedules.nextRunAt!)}`).limit(args.limit).offset(0)
    const priorStatuses = new Map((eligible as Record<string, unknown>[]).map((row) => [row.id as string, row.lastStatus as string | null]))
    if (eligible.length === 0) return []
    const candidateIds = (eligible as Record<string, unknown>[]).map((row) => row.id as string)
    // One conditional UPDATE claims every candidate still eligible (D1 serializes it per database): each row gets its own
    // token, and the re-read keeps exactly the rows won here.
    const tokens = new Map(candidateIds.map((id) => [id, uuidv7()]))
    const batch = d1ClaimTokens(tokens)
    const updated = await this.db.update(this.config.schedulesTable).set({ lastStatus: "running", leaseOwner: args.workerId, leaseExpiresAt, claimToken: batch.tokenOf(schedules.id!) }).where(and(
      batch.claimed(schedules.id!), eq(schedules.enabled!, true), lte(schedules.nextRunAt!, now), notBackingOff, isNull(schedules.quarantinedAt), leaseFree,
    ))
    if (getAffectedRows(updated) === 0) return []
    const rows = await this.db.select().from(this.config.schedulesTable).where(and(
      batch.claimed(schedules.id!), eq(schedules.claimToken!, batch.tokenOf(schedules.id!)),
      eq(schedules.leaseOwner!, args.workerId), eq(schedules.lastStatus!, "running"), gt(schedules.leaseExpiresAt!, d1CurrentEpochMilliseconds()),
    )).limit(candidateIds.length)
    const won = new Set((rows as Record<string, unknown>[]).map((row) => row.id as string))
    const claimed = candidateIds.filter((id) => won.has(id)).map((id) => ({ id }))
    // The re-read has no defined order; hand the claims back oldest-due first, the order they were won in.
    const claimOrder = new Map(claimed.map(({ id }, index) => [id, index]))
    const resultClaims: FencedScheduleClaim[] = []
    for (const row of [...(rows as Record<string, unknown>[])].sort((a, b) => claimOrder.get(a.id as string)! - claimOrder.get(b.id as string)!)) {
      const priorStatus = priorStatuses.get(row.id as string) ?? null
      try {
        // Claiming marks the scheduler lease as running. Keep the execution state
        // observed before that write for overlapPolicy decisions.
        resultClaims.push({ ...toScheduleClaim({ ...row, lastStatus: priorStatus }), fence: createFencingToken(fencingResource("schedule", row.id as string), args.workerId, row.claimToken as string) })
      } catch (error) {
        // A row that cannot be decoded is set aside and the rest of the batch goes on.
        if (!isInvalidScheduleScope(error)) throw error
        const quarantined = await this.db.update(this.config.schedulesTable).set({ quarantinedAt: d1CurrentEpochMilliseconds(), quarantineReason: INVALID_SCOPE_QUARANTINE, lastStatus: priorStatus, leaseOwner: null, claimToken: null, leaseExpiresAt: null })
          .where(and(eq(schedules.id!, row.id as string), eq(schedules.claimToken!, row.claimToken as string)))
        if (getAffectedRows(quarantined) > 0) reportScheduleQuarantine(args, row.id as string, INVALID_SCOPE_QUARANTINE)
      }
    }
    const tenantIds = resultClaims.filter((claim) => claim.tenantId !== null).map((claim) => claim.tenantId as string)
    if (tenantIds.length > 0 && this.config.resolveTenantTimezones) {
      const tzMap = await this.config.resolveTenantTimezones(this.db, tenantIds, this.platformTimezone)
      for (const claim of resultClaims) {
        if (claim.tenantId && tzMap.has(claim.tenantId)) claim.timezone = tzMap.get(claim.tenantId)!
      }
    }
    for (const claim of resultClaims) {
      if (!claim.timezone) claim.timezone = this.platformTimezone
    }
    return resultClaims
  }


  /** The rows a requester may reach: its own scope and, for a tenant, its own tenant (the filters the job store applies). */
  private requesterFilters(requester: GetScheduleArgs["requester"]) {
    const schedules = this.config.columnMap.schedules
    const tenantId = requesterTenantId(requester)
    return [eq(schedules.scope!, requesterJobScope(requester)), ...(tenantId === null ? [] : [eq(schedules.tenantId!, tenantId)])]
  }

  private async readSchedule(conditions: ReturnType<typeof eq>[]): Promise<StoredSchedule | null> {
    const rows = await this.db.select().from(this.config.schedulesTable).where(and(...conditions)).limit(1)
    return rows[0] ? decodeStoredSchedule(normalizeDrizzleScheduleRow(rows[0] as Record<string, unknown>)) : null
  }

  /** Creates the schedule with the authority the caller captured; the same request again returns the existing schedule (the id is the idempotency key). */
  async createSchedule(args: CreateScheduleArgs): Promise<CreateScheduleResult> {
    const prepared = prepareScheduleCreate(args)
    const schedules = this.config.columnMap.schedules
    const raw = scheduleInsertValues(prepared, schedules)
    // D1 cannot bind a Date to a column that does not encode it itself: such columns take epoch milliseconds.
    const values = Object.fromEntries(Object.entries(raw).map(([key, value]) => [key, d1ColumnInputValue(schedules[key]!, value)]))
    const insertion = this.db.insert(this.config.schedulesTable).values(values) as { onConflictDoNothing?: () => unknown }
    // INSERT ... ON CONFLICT DO NOTHING keeps a replay free of provider errors; the number of changed rows says whether this call created the row.
    // A session without the conflict clause falls back to unique-violation detection along the whole cause chain (D1 wraps errors in DrizzleQueryError).
    let created = false
    try {
      if (typeof insertion.onConflictDoNothing === "function") created = getAffectedRows(await insertion.onConflictDoNothing()) > 0
      else { await insertion; created = true }
    } catch (error) {
      if (!isUniqueViolation(error, "d1")) throw normalizeDrizzleError(error, "d1")
    }
    const stored = await this.readSchedule([eq(schedules.id!, prepared.id)])
    if (created && stored !== null) return { created: true, schedule: stored }
    return replayScheduleCreate(stored, prepared)
  }

  async getSchedule(args: GetScheduleArgs): Promise<StoredSchedule | null> {
    return this.readSchedule([eq(this.config.columnMap.schedules.id!, args.scheduleId), ...this.requesterFilters(args.requester)])
  }

  /** Stops the schedule from being claimed; true when it exists in the requester's scope and is disabled afterwards. */
  async disableSchedule(args: DisableScheduleArgs): Promise<boolean> {
    const schedules = this.config.columnMap.schedules
    const reach = [eq(schedules.id!, args.scheduleId), ...this.requesterFilters(args.requester)]
    await this.db.update(this.config.schedulesTable).set({ enabled: false }).where(and(...reach))
    return (await this.readSchedule(reach))?.enabled === false
  }

  /** Clears a schedule's quarantine so it can be claimed again; false when it does not exist or is not quarantined. */
  async clearScheduleQuarantine(scheduleId: string): Promise<boolean> {
    const schedules = this.config.columnMap.schedules
    const result = await this.db.update(this.config.schedulesTable).set({ quarantinedAt: null, quarantineReason: null }).where(and(eq(schedules.id!, scheduleId), isNotNull(schedules.quarantinedAt)))
    return getAffectedRows(result) > 0
  }

  async advanceSchedule(args: FencedAdvanceScheduleArgs): Promise<boolean> {
    const fence = coveringFence(args.fence, "schedule", args.scheduleId)
    if (!fence) return false
    const schedules = this.config.columnMap.schedules
    // The consecutive-failure counter changes in this same fenced write: a failure increments it (clamped), anything else resets it.
    const failureCount = args.lastStatus === "failed" ? sql`MIN(${schedules.failureCount!}, ${FAILURE_COUNT_INCREMENT_CEILING}) + 1` : 0
    const values: Record<string, unknown> = { nextRunAt: args.nextRunAt, lastRunAt: args.lastRunAt, lastStatus: args.lastStatus, lastError: args.lastError ?? null, leaseOwner: null, leaseExpiresAt: null, claimToken: null, failureCount }
    const consumed = scheduleOccurrencesConsumed(args)
    if (schedules.remainingOccurrences && consumed > 0) values.remainingOccurrences = sql`CASE WHEN ${schedules.remainingOccurrences} IS NULL THEN NULL ELSE MAX(${schedules.remainingOccurrences} - ${consumed}, 0) END`
    // Failure backoff: no owner or token, so the row is unleased, but it is not claimable before retryAt.
    if (args.lastStatus === "failed" && args.retryAt) values.leaseExpiresAt = d1ColumnInputValue(schedules.leaseExpiresAt!, args.retryAt)
    const result = await this.db.update(this.config.schedulesTable).set(values).where(and(eq(schedules.id!, args.scheduleId), eq(schedules.leaseOwner!, fence.owner), eq(schedules.claimToken!, fence.token), eq(schedules.lastStatus!, "running"), gt(schedules.leaseExpiresAt!, d1CurrentEpochMilliseconds())))
    return getAffectedRows(result) > 0
  }

  async renewScheduleLease(args: RenewScheduleLeaseArgs): Promise<boolean> {
    const fence = coveringFence(args.fence, "schedule", args.scheduleId)
    if (!fence) return false
    assertDurableIdentifier(fence.owner, "workerId", 100)
    const schedules = this.config.columnMap.schedules
    // Only a positive extension is meaningful. The absolute expiry is computed
    // on the database clock so writes never mix app and DB time, and a renewal
    // moves the expiry forward only: a smaller extension never shortens a lease.
    if (!Number.isFinite(args.extendByMs) || args.extendByMs <= 0) return false
    const leaseExpiresAt = d1EpochMillisecondsAfter(args.extendByMs)
    const result = await this.db.update(this.config.schedulesTable).set({ leaseExpiresAt: sql`MAX(${schedules.leaseExpiresAt!}, ${leaseExpiresAt})` }).where(and(
      eq(schedules.id!, args.scheduleId), eq(schedules.leaseOwner!, fence.owner), eq(schedules.claimToken!, fence.token),
      eq(schedules.lastStatus!, "running"), gt(schedules.leaseExpiresAt!, d1CurrentEpochMilliseconds()),
    ))
    return getAffectedRows(result) > 0
  }

  async releaseSchedule(args: FencedReleaseScheduleArgs): Promise<boolean> {
    const fence = coveringFence(args.fence, "schedule", args.scheduleId)
    if (!fence) return false
    const schedules = this.config.columnMap.schedules
    const result = await this.db.update(this.config.schedulesTable).set({ lastStatus: "idle", leaseOwner: null, leaseExpiresAt: null, claimToken: null }).where(and(eq(schedules.id!, args.scheduleId), eq(schedules.leaseOwner!, fence.owner), eq(schedules.claimToken!, fence.token), eq(schedules.lastStatus!, "running"), gt(schedules.leaseExpiresAt!, d1CurrentEpochMilliseconds())))
    return getAffectedRows(result) > 0
  }

  static { explainMissingDomain(this.prototype, "d1") }
}

export function createDrizzleScheduleStore(db: DrizzleSessionLike, config: DrizzleScheduleStoreConfig, platformTimezone?: string): DrizzleScheduleStore {
  return withSchemaGuard(new DrizzleScheduleStore(db, config, platformTimezone), config.schemaGuard)
}
