import { ConfigurationError } from "../domain/errors"
import type { ClaimDueJobsArgs, JobRequester, StoredJob } from "./types"

/**
 * Tenant fairness for job claims (opt-in). A claim that sets `fairness` shares its slots across the tenants that have due work, in a
 * ring the claimer walks round by round, instead of taking the due jobs of the whole queue in `(priority, run_at, id)` order. See
 * `docs/spec/execution.md`, "Tenant fairness".
 */
export interface JobClaimFairness {
  /**
   * Whose jobs the claim reaches. A `system` requester must set `"all-tenants"`: its fair claim takes the jobs of every tenant, which its plain
   * claim never does, so the widening is a choice of its own. A `tenant` or `platform` requester must not set it: it keeps its own scope.
   */
  readonly reach?: "all-tenants"
  /**
   * At most this many live running jobs (a lease that has not expired, a reservation included) per tenant. A claim never takes a job
   * of a tenant that is at the limit, and never lifts a tenant above it, with any number of dispatchers claiming at once. A job whose
   * lease expired no longer counts. The jobs that have no tenant are not limited. Omit it for no limit.
   */
  readonly maxRunningPerTenant?: number
}

/** A fairness group: a tenant id, or `null` for the jobs that have no tenant (system and platform jobs). `null` is first in the ring. */
export type FairGroup = string | null

/** Claim rounds of one fair claim: the first shares the slots evenly, each later one hands the slots a tenant could not use to the tenants that used all of theirs. */
export const MAX_FAIR_ROUNDS = 4

/** Most cursors one store instance remembers (one per worker and requester); the least recently used is forgotten, which restarts that ring. */
export const MAX_FAIR_CURSORS = 1024

/**
 * Returns the validated, frozen setting for this requester. Fails closed with a `ConfigurationError`: a non-object, an unknown key, a limit that
 * is not a positive safe integer, a `system` requester without `reach: "all-tenants"`, or any other requester with a `reach`.
 */
export function validateJobClaimFairness(value: unknown, requester: JobRequester): JobClaimFairness {
  if (typeof value !== "object" || value === null || Array.isArray(value)) throw new ConfigurationError("fairness must be an object, for example { reach: \"all-tenants\" }")
  const record = value as Record<string, unknown>
  for (const key of Object.keys(record)) {
    if (key !== "reach" && key !== "maxRunningPerTenant") throw new ConfigurationError(`fairness has no setting '${key}'. Fix: remove it; the settings are reach and maxRunningPerTenant.`)
  }
  const reach = record.reach
  if (requester.scope === "system") {
    if (reach !== "all-tenants") throw new ConfigurationError("A fair claim by a system requester takes the jobs of every tenant, so it must say so. Fix: set fairness.reach to \"all-tenants\", or remove fairness to claim system jobs only.")
  } else if (reach !== undefined) {
    throw new ConfigurationError(`fairness.reach is for a system requester only; a ${requester.scope} requester claims its own scope. Fix: remove fairness.reach.`)
  }
  const limit = record.maxRunningPerTenant
  if (limit !== undefined && (typeof limit !== "number" || !Number.isSafeInteger(limit) || limit < 1)) {
    throw new ConfigurationError("fairness.maxRunningPerTenant must be a positive safe integer. Fix: set it to the most running jobs one tenant may hold, or remove it for no limit.")
  }
  return Object.freeze({ ...(reach === undefined ? {} : { reach: "all-tenants" as const }), ...(limit === undefined ? {} : { maxRunningPerTenant: limit }) })
}

/** What a store supplies to a fair claim. Every method reads and writes through the store's own claim queries, so ordering, partition and authority rules are the ones of the plain claim. */
export interface FairClaimDriver {
  /**
   * The tenants after `after` and up to `through` (inclusive; `undefined`: no bound), ascending by id, that have a job the claim could take now:
   * at most `rows` of them, where one tenant may repeat in adjacent rows. Its cost must not grow with the jobs that are not due.
   */
  dueTenants(after: string | undefined, through: string | undefined, rows: number): Promise<readonly string[]>
  /** Called once with the groups picked, before any claim. Returns the groups the claim may serve (a limit enforcing store takes its tenant locks here and drops a tenant another dispatcher is serving). */
  prepare?(groups: readonly FairGroup[]): Promise<readonly FairGroup[]>
  /** The lowest priority after `after` (`undefined`: any) at which the group has a job the claim could take now, or `undefined`. */
  nextPriority(group: FairGroup, after: number | undefined): Promise<number | undefined>
  /** Claims up to `quota` jobs of one group at one priority in `(run_at, id)` order, within the tenant limit. Returns the jobs it claimed, in that order. */
  claimPriority(group: FairGroup, priority: number, quota: number): Promise<readonly StoredJob[]>
  /** Slots the group may still take under its limit, when the store counts them before claiming. Omit when there is no such count. */
  room?(group: FairGroup): number
}

/** How `slots` are shared by `groups` (at most `slots`): the same number each, the remainder to the first groups in ring order. */
export function fairQuotas(slots: number, groups: number): number[] {
  const base = Math.floor(slots / groups)
  const extra = slots % groups
  return Array.from({ length: groups }, (_, index) => base + (index < extra ? 1 : 0))
}

export interface FairClaimResult {
  /** The claimed jobs, interleaved by tenant: the first job of each tenant in ring order, then the second of each, and so on. */
  readonly jobs: StoredJob[]
  /** The ring position to start after next time: the last group this claim offered a share, or the one it started from when none had work. */
  readonly cursor: FairGroup | undefined
  /** The groups this claim offered a share, in ring order. */
  readonly offered: readonly FairGroup[]
}

/** Up to `max` groups with work after `after` and up to `through`, in ring order: the `null` group first, then tenants. */
async function groupsBetween(driver: FairClaimDriver, after: FairGroup | undefined, through: FairGroup | undefined, max: number): Promise<FairGroup[]> {
  const groups: FairGroup[] = after === undefined && await driver.nextPriority(null, undefined) !== undefined ? [null] : []
  if (through === null) return groups
  let last = after ?? undefined
  while (groups.length < max) {
    const rows = max - groups.length
    const tenants = await driver.dueTenants(last, through, rows)
    for (const tenant of tenants) if (groups.length < max && groups[groups.length - 1] !== tenant) groups.push(tenant)
    if (tenants.length < rows) break
    last = tenants[tenants.length - 1]
  }
  return groups
}

async function pickGroups(driver: FairClaimDriver, cursor: FairGroup | undefined, max: number): Promise<FairGroup[]> {
  const picked = await groupsBetween(driver, cursor, undefined, max)
  // The ring wraps: the groups up to and including the cursor, which the first pass did not reach.
  if (picked.length < max && cursor !== undefined) picked.push(...await groupsBetween(driver, undefined, cursor, max - picked.length))
  return picked
}

/** One group's share: its due priorities lowest first, so that the jobs that are not due are never read, up to `quota` jobs or the room left under its limit. */
async function claimGroup(driver: FairClaimDriver, group: FairGroup, quota: number): Promise<StoredJob[]> {
  const want = Math.min(quota, driver.room?.(group) ?? quota)
  const jobs: StoredJob[] = []
  let priority: number | undefined
  while (jobs.length < want) {
    priority = await driver.nextPriority(group, priority)
    if (priority === undefined) break
    jobs.push(...await driver.claimPriority(group, priority, want - jobs.length))
  }
  return jobs
}

/**
 * One fair claim of at most `limit` jobs. It offers a share to up to `limit` groups that have work, starting after `cursor` in ring order,
 * so with N groups due every group is offered a share within ceil(N / limit) consecutive claims that start from each claim's returned
 * cursor. The shares are even; a share a group cannot use (it has fewer due jobs, or is at its limit) is handed, in up to
 * {@link MAX_FAIR_ROUNDS} rounds, to the groups that used all of theirs. Within a group the claim order is the store's own.
 */
export async function fairClaim(driver: FairClaimDriver, options: { readonly limit: number; readonly cursor: FairGroup | undefined }): Promise<FairClaimResult> {
  const offered = await pickGroups(driver, options.cursor, options.limit)
  const cursor = offered.length > 0 ? offered[offered.length - 1]! : options.cursor
  const perGroup = new Map<FairGroup, StoredJob[]>()
  let claimed = 0
  let active: readonly FairGroup[] = driver.prepare ? await driver.prepare(offered) : offered
  for (let round = 0; round < MAX_FAIR_ROUNDS && active.length > 0 && claimed < options.limit; round += 1) {
    const quotas = fairQuotas(options.limit - claimed, active.length)
    const saturated: FairGroup[] = []
    for (let index = 0; index < active.length; index += 1) {
      const group = active[index]!
      const quota = quotas[index]!
      const jobs = await claimGroup(driver, group, quota)
      if (jobs.length > 0) {
        const list = perGroup.get(group) ?? []
        list.push(...jobs)
        perGroup.set(group, list)
        claimed += jobs.length
      }
      if (jobs.length >= quota) saturated.push(group)
    }
    active = saturated
  }
  const lists = offered.map((group) => perGroup.get(group) ?? [])
  const jobs: StoredJob[] = []
  for (let rank = 0; lists.some((list) => rank < list.length); rank += 1) {
    for (const list of lists) if (rank < list.length) jobs.push(list[rank]!)
  }
  return { jobs, cursor, offered }
}

/** Where each dispatcher's ring stands, in the memory of one store instance. A restart or an eviction starts the ring over, which keeps the bound. */
export class FairClaimCursors {
  private readonly cursors = new Map<string, FairGroup>()

  get(key: string): FairGroup | undefined { return this.cursors.get(key) }

  set(key: string, group: FairGroup): void {
    this.cursors.delete(key)
    this.cursors.set(key, group)
    if (this.cursors.size > MAX_FAIR_CURSORS) this.cursors.delete(this.cursors.keys().next().value as string)
  }
}

/** One ring per worker and requester. */
export function fairCursorKey(args: Pick<ClaimDueJobsArgs, "workerId" | "requester">): string {
  return JSON.stringify([args.workerId, args.requester.scope, args.requester.scope === "tenant" ? args.requester.tenantId : null])
}

/**
 * The fair claim of a store: `run` walks the ring from this dispatcher's cursor (`fairClaim`, inside whatever transaction the store needs), and the
 * cursor moves on only when it returned, so a claim that failed or was rolled back is offered the same tenants again.
 */
export async function claimFairly(cursors: FairClaimCursors, args: ClaimDueJobsArgs, run: (options: { readonly limit: number; readonly cursor: FairGroup | undefined }) => Promise<FairClaimResult>): Promise<StoredJob[]> {
  const key = fairCursorKey(args)
  const result = await run({ limit: args.limit, cursor: cursors.get(key) })
  if (result.cursor !== undefined) cursors.set(key, result.cursor)
  return result.jobs
}
