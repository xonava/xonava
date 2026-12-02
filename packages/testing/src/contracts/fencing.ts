import { describe, expect, it } from "vitest"
import { FENCING_KINDS, FencedOutError, fencingResource, fencingResourceKind, type FencingKind, type FencingToken } from "@xonava/core/domain"
import type { InboxKey, InboxPort, InboxRecord, LeasePort, LeaseResourceKey, OutboxDeliveryKey, OutboxDeliveryRecord, OutboxStore } from "@xonava/core/events"
import { inboxClaimFence, outboxClaimFence } from "@xonava/core/events"
import type { JobRequester, JobStore, ScheduleStore } from "@xonava/core/execution"
import type { WorkflowStore } from "@xonava/core/workflow"

/** One of the two resources of a kind that the contract fences against each other. */
export type FencingSlot = "a" | "b"

/**
 * One component's side of the fencing contract. A subject hands out fences by claiming a resource (`grant`) and exercises the
 * guarded operation (`act`): it must change nothing when the fence is refused and may consume the claim when it is accepted, so
 * the contract accepts a genuine fence at most once per grant. `act` returns whether the fence was accepted; a refusal reported as
 * `{ applied: false, reason: "fenced-out" }`, as `false`, or by throwing `FencedOutError` is `false`. Any other failure throws.
 */
export interface FencingSubject {
  readonly kind: FencingKind
  /** Deletes every resource the subject created. Called before each scenario. */
  reset(): Promise<void>
  /** Claims the slot's resource for `owner`: seeds it on first use, and takes it over when its previous claim has lapsed. */
  grant(slot: FencingSlot, owner: string): Promise<FencingToken>
  /** The guarded operation, run under `fence` against the slot's resource. */
  act(slot: FencingSlot, fence: FencingToken): Promise<boolean>
  /** Lapses the live claim of the slot on the store's own clock, so that another owner can claim the resource. */
  expire(slot: FencingSlot): Promise<void>
}

/** True for a refusal (`FencedOutError`); rethrows everything else. */
export async function refusedAsFencedOut(operation: () => Promise<unknown>): Promise<boolean> {
  try { await operation(); return true } catch (error) {
    if (error instanceof FencedOutError) return false
    throw error
  }
}

const MS = 60_000
const SYSTEM_SCOPE = { kind: "system" as const, systemKey: "framework" }

// ------------------------------------------------------------------------------------------------ subjects

export interface JobFencingOptions {
  readonly store: JobStore
  readonly reset: () => Promise<void>
  /** Lapses the lease of one job on the store's clock. */
  readonly expireLease: (jobId: string) => Promise<void>
  readonly requester?: JobRequester
  /** The `now` handed to a caller-clocked store (omit for stores that use the database clock). */
  readonly now?: () => Date
}

/** Jobs: grant is `claimDue`, act is `renewLease` (stale claims are `false`; the transition methods report `{ applied: false, reason: "fenced-out" }`). */
export function jobFencingSubject(options: JobFencingOptions): FencingSubject {
  const requester = options.requester ?? { scope: "system" as const }
  const ids = new Map<FencingSlot, string>()
  let runs = 0
  return {
    kind: "job",
    reset: async () => { ids.clear(); await options.reset() },
    expire: async (slot) => { await options.expireLease(ids.get(slot)!) },
    grant: async (slot, owner) => {
      if (!ids.has(slot)) {
        const job = await options.store.enqueue({ requester, job: { executionScope: SYSTEM_SCOPE, jobType: `fencing.${slot}.${++runs}`, jobVersion: 1, payload: {}, maxAttempts: 5, runAt: new Date(Date.now() - 60_000) } })
        ids.set(slot, job.id)
      }
      const claimed = await options.store.claimDue({ requester, workerId: owner, leaseDurationMs: MS, limit: 1, ...(options.now ? { now: options.now() } : {}) })
      const mine = claimed.find((job) => job.id === ids.get(slot))
      if (!mine?.fence) throw new Error(`the job store did not hand out a fenced claim for slot ${slot}`)
      return mine.fence
    },
    act: (slot, fence) => options.store.renewLease({ jobId: ids.get(slot)!, fence, extendByMs: MS }),
  }
}

export interface WorkflowFencingOptions {
  readonly store: WorkflowStore
  readonly reset: () => Promise<void>
  readonly expireLease: (instanceId: string) => Promise<void>
  readonly now?: () => Date
}

/** Workflows: grant is `claimDue`, act is `renewLease`. */
export function workflowFencingSubject(options: WorkflowFencingOptions): FencingSubject {
  const ids = new Map<FencingSlot, string>()
  const revisions = new Map<FencingSlot, number>()
  let runs = 0
  return {
    kind: "workflow",
    reset: async () => { ids.clear(); revisions.clear(); await options.reset() },
    expire: async (slot) => { await options.expireLease(ids.get(slot)!) },
    grant: async (slot, owner) => {
      if (!ids.has(slot)) {
        const id = `fencing-${slot}-${++runs}-${Math.random().toString(36).slice(2, 8)}`
        await options.store.start({ id, workflowType: "fencing.contract", workflowVersion: 1, executionScope: { kind: "tenant", tenantId: "fencing" }, initialStep: "begin", variables: {} })
        ids.set(slot, id)
      }
      const claims = await options.store.claimDue({ workerId: owner, limit: 1, leaseDurationMs: MS, ...(options.now ? { now: options.now() } : {}) })
      const mine = claims.find((claim) => claim.instance.id === ids.get(slot))
      if (!mine) throw new Error(`the workflow store did not hand out a fenced claim for slot ${slot}`)
      revisions.set(slot, mine.instance.revision)
      return mine.fence
    },
    act: (slot, fence) => options.store.renewLease({ instanceId: ids.get(slot)!, revision: revisions.get(slot)!, fence }, MS),
  }
}

export interface ScheduleFencingOptions {
  readonly store: ScheduleStore
  readonly reset: () => Promise<void>
  /** Inserts a schedule that is due now. */
  readonly seed: (scheduleId: string) => Promise<void>
  readonly expireLease: (scheduleId: string) => Promise<void>
  readonly now?: () => Date
}

/** Schedules: grant is `claimDueSchedules`, act is `renewScheduleLease` (`advanceSchedule` and `releaseSchedule` return `false` the same way). */
export function scheduleFencingSubject(options: ScheduleFencingOptions): FencingSubject {
  const ids = new Map<FencingSlot, string>()
  let runs = 0
  return {
    kind: "schedule",
    reset: async () => { ids.clear(); await options.reset() },
    expire: async (slot) => { await options.expireLease(ids.get(slot)!) },
    grant: async (slot, owner) => {
      if (!ids.has(slot)) {
        const id = `fencing-${slot}-${++runs}`
        await options.seed(id)
        ids.set(slot, id)
      }
      const claims = await options.store.claimDueSchedules({ workerId: owner, limit: 1, leaseDurationMs: MS, ...(options.now ? { now: options.now() } : {}) })
      const mine = claims.find((claim) => claim.scheduleId === ids.get(slot))
      if (!mine) throw new Error(`the schedule store did not hand out a fenced claim for slot ${slot}`)
      return mine.fence
    },
    act: (slot, fence) => options.store.renewScheduleLease({ scheduleId: ids.get(slot)!, fence, now: options.now?.() ?? new Date(), extendByMs: MS }),
  }
}

export interface DeliveryFencingOptions<TKey, TRecord> {
  readonly reset: () => Promise<void>
  /** The pending record of a slot (two distinct keys). */
  readonly record: (slot: FencingSlot) => TRecord
  /** Lapses the live claim of one record on the store's clock. */
  readonly expire: (slot: FencingSlot) => Promise<void>
  readonly keyOf: (record: TRecord) => TKey
}

/** Inbox: grant is `claim`, act is `renew`. */
export function inboxFencingSubject(options: DeliveryFencingOptions<InboxKey, InboxRecord> & { readonly inbox: InboxPort }): FencingSubject {
  const key = (slot: FencingSlot): InboxKey => options.keyOf(options.record(slot))
  return {
    kind: "inbox",
    reset: options.reset,
    expire: options.expire,
    grant: async (slot, owner) => {
      await options.inbox.observe(options.record(slot))
      const claimed = await options.inbox.claim(key(slot), owner, MS)
      const fence = claimed === null ? null : inboxClaimFence(claimed)
      if (fence === null) throw new Error(`the inbox did not hand out a claim for slot ${slot}`)
      return fence
    },
    act: (slot, fence) => refusedAsFencedOut(() => options.inbox.renew(key(slot), fence, MS)),
  }
}

/** Outbox: grant is `claim`, act is `recordFailure` (the accepted call consumes the claim and schedules a retry). */
export function outboxFencingSubject(options: DeliveryFencingOptions<OutboxDeliveryKey, OutboxDeliveryRecord> & { readonly outbox: OutboxStore }): FencingSubject {
  const key = (slot: FencingSlot): OutboxDeliveryKey => options.keyOf(options.record(slot))
  return {
    kind: "outbox",
    reset: options.reset,
    expire: options.expire,
    grant: async (slot, owner) => {
      await options.outbox.append(options.record(slot))
      const claimed = await options.outbox.claim(key(slot), owner, MS)
      const fence = claimed === null ? null : outboxClaimFence(claimed)
      if (fence === null) throw new Error(`the outbox did not hand out a claim for slot ${slot}`)
      return fence
    },
    act: (slot, fence) => refusedAsFencedOut(() => options.outbox.recordFailure(key(slot), fence, "FENCING_CONTRACT", 0, 50)),
  }
}

export interface LeaseFencingOptions {
  readonly leases: LeasePort
  readonly reset: () => Promise<void>
  /** Two distinct resources. */
  readonly resource: (slot: FencingSlot) => LeaseResourceKey
  readonly expire: (slot: FencingSlot) => Promise<void>
}

/** Leases: grant is `acquire`, act is `renew`. */
export function leaseFencingSubject(options: LeaseFencingOptions): FencingSubject {
  return {
    kind: "lease",
    reset: options.reset,
    expire: options.expire,
    grant: async (slot, owner) => {
      const lease = await options.leases.acquire(options.resource(slot), owner, MS)
      if (lease === null) throw new Error(`the lease of slot ${slot} is still held`)
      return lease.fence
    },
    act: (slot, fence) => refusedAsFencedOut(() => options.leases.renew(options.resource(slot), fence, MS)),
  }
}

// ------------------------------------------------------------------------------------------------ the contract

/** The same identifying parts under another component kind: what a confused or malicious caller would present. */
function asKind(resource: string, kind: FencingKind): string {
  return `${kind}:${resource.slice(resource.indexOf(":") + 1)}`
}

/**
 * One fencing abstraction for every component (docs/spec/execution.md, "Fencing"). For each subject it proves that a store
 * refuses, in the same statement that would mutate, every fence that is not the live grant of exactly the resource addressed:
 * a stale token, another owner's token, the token of an expired lease after another worker re-claimed, a token granted for
 * another resource of the same kind, and a token presented as another component kind (inbox and outbox, or job and workflow,
 * share tables and key parts), and that a refusal changes nothing, so the genuine fence is still accepted afterwards.
 */
export function runFencingContractTests(label: string, subjects: readonly FencingSubject[]): void {
  for (const subject of subjects) {
    describe(`Fencing contract: ${label} ${subject.kind}`, { concurrent: false }, () => {
      const fresh = async (): Promise<FencingSubject> => { await subject.reset(); return subject }

      it("hands out a fence for exactly the resource it claimed, owned by the claimer", async () => {
        const s = await fresh()
        const fence = await s.grant("a", "owner-a")
        expect(fencingResourceKind(fence.resource)).toBe(subject.kind)
        expect(fence.owner).toBe("owner-a")
        expect(fence.token.length).toBeGreaterThan(0)
        expect(fence.resource).not.toBe((await s.grant("b", "owner-b")).resource)
        expect(await s.act("a", fence)).toBe(true)
      })

      it("refuses a stale or invented token and another owner's token, and a refusal changes nothing", async () => {
        const s = await fresh()
        const fence = await s.grant("a", "owner-a")
        expect(await s.act("a", { ...fence, token: `${fence.token}-stale` })).toBe(false)
        expect(await s.act("a", { ...fence, token: "never-issued" })).toBe(false)
        expect(await s.act("a", { ...fence, token: fence.token.slice(0, -1) })).toBe(false)
        expect(await s.act("a", { ...fence, owner: "intruder" })).toBe(false)
        expect(await s.act("a", { ...fence, owner: `${fence.owner}-2` })).toBe(false)
        expect(await s.act("a", { resource: fence.resource, owner: fence.owner, token: "" })).toBe(false)
        expect(await s.act("a", fence)).toBe(true)
      })

      it("refuses the token of an expired lease once another worker has claimed the resource", async () => {
        const s = await fresh()
        const first = await s.grant("a", "owner-a")
        await s.expire("a")
        expect(await s.act("a", first), "an expired lease's own fence is not live").toBe(false)
        const second = await s.grant("a", "owner-b")
        expect(second.token).not.toBe(first.token)
        expect(await s.act("a", first), "the old fence stays refused after the takeover").toBe(false)
        expect(await s.act("a", { ...first, owner: second.owner }), "neither does the old token under the new owner").toBe(false)
        expect(await s.act("a", second)).toBe(true)
      })

      it("never lets a token from one resource fence another resource", async () => {
        const s = await fresh()
        const a = await s.grant("a", "owner-a")
        const b = await s.grant("b", "owner-a")
        expect(a.resource).not.toBe(b.resource)
        expect(await s.act("b", a), "a's fence against b").toBe(false)
        expect(await s.act("a", b), "b's fence against a").toBe(false)
        expect(await s.act("a", { ...a, resource: b.resource }), "a's owner and token under b's resource name, against a").toBe(false)
        expect(await s.act("b", { ...a, resource: b.resource }), "a's owner and token under b's resource name, against b").toBe(false)
        expect(await s.act("b", { ...b, resource: a.resource }), "b's owner and token under a's resource name, against b").toBe(false)
        expect(await s.act("a", a)).toBe(true)
        expect(await s.act("b", b)).toBe(true)
      })

      it("never accepts a fence presented as another component kind", async () => {
        const s = await fresh()
        const fence = await s.grant("a", "owner-a")
        for (const kind of FENCING_KINDS.filter((candidate) => candidate !== subject.kind)) {
          expect(await s.act("a", { ...fence, resource: asKind(fence.resource, kind) }), `presented as ${kind}`).toBe(false)
        }
        expect(await s.act("a", { ...fence, resource: fencingResource(subject.kind, "unrelated") }), "another resource of the same kind").toBe(false)
        expect(await s.act("a", fence)).toBe(true)
      })
    })
  }
}

