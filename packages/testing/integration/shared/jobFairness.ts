import { describe, expect, it } from "vitest"
import type { ClaimDueJobsArgs, JobClaimFairness, JobRequester, StoredJob } from "@xonava/core/execution"
import { TIMING_SCALE } from "../../../core/src/__tests__/timing.js"
import type { JobStoreDifferentialDriver } from "./jobStoreDifferential.js"

const SYSTEM: JobRequester = { scope: "system" }
const tenantRequester = (tenantId: string): JobRequester => ({ scope: "tenant", tenantId, actorId: "actor" })
const PLATFORM: JobRequester = { scope: "platform", actorId: "actor" }
const HOUR = 3_600_000
const BASE = Date.UTC(2020, 0, 1)
const TIMEOUT = Math.ceil(120_000 * TIMING_SCALE)

interface Spec { tenant: string | null; n: number; priority?: number; partition?: string; platform?: boolean; runAt?: number }

/**
 * Tenant fairness against the real stores: the bound within which every tenant is reached, that a claim without the setting is unchanged, that order
 * inside a tenant is the plain claim's, the running limit with claimers racing, and that racing claimers neither claim a job twice nor leave one behind.
 */
export function defineJobFairness(label: string, driver: JobStoreDifferentialDriver): void {
  let ordinal = 0
  const enqueue = async (spec: Spec): Promise<void> => {
    for (let index = 0; index < spec.n; index += 1) {
      ordinal += 1
      const executionScope = spec.platform === true ? { kind: "platform" as const, platformKey: "default" }
        : spec.tenant === null ? { kind: "system" as const, systemKey: "framework" } : { kind: "tenant" as const, tenantId: spec.tenant }
      await driver.store.enqueue({
        requester: SYSTEM,
        job: { executionScope, jobType: "fair", jobVersion: 1, payload: {}, runAt: new Date(spec.runAt ?? BASE + ordinal), priority: spec.priority ?? 0, ...(spec.partition === undefined ? {} : { partitionKey: spec.partition }) },
      })
    }
  }
  const claim = (limit: number, extra: Partial<ClaimDueJobsArgs> = {}, fairness: JobClaimFairness | null = {}): Promise<StoredJob[]> => driver.store.claimDue({
    limit, workerId: "w1", leaseDurationMs: HOUR, requester: SYSTEM, ...(fairness === null ? {} : { fairness }), ...extra,
  })
  const groupOf = (job: StoredJob): string => job.tenantId ?? "-"
  const count = (jobs: readonly StoredJob[]): Record<string, number> => jobs.reduce<Record<string, number>>((all, job) => ({ ...all, [groupOf(job)]: (all[groupOf(job)] ?? 0) + 1 }), {})
  const liveRunning = async (): Promise<Record<string, number>> => (await driver.dump())
    .filter((row) => row.status === "running" && row.leaseExpiresAt !== null && row.leaseExpiresAt > Date.now() && row.tenantId !== null)
    .reduce<Record<string, number>>((all, row) => ({ ...all, [row.tenantId!]: (all[row.tenantId!] ?? 0) + 1 }), {})

  describe(`tenant fairness: ${label}`, () => {
    it("offers every tenant a share within ceil(tenants / limit) claims, whatever the backlog of one", async () => {
      await driver.reset()
      await enqueue({ tenant: "t-huge", n: 40, priority: -5, runAt: BASE - HOUR })
      const small = ["t-a", "t-b", "t-c", "t-d", "t-e", "t-f"]
      for (const tenant of small) await enqueue({ tenant, n: 2 })
      await enqueue({ tenant: null, n: 2 })
      // 8 groups (the jobs without a tenant are one), 3 slots: 3 claims.
      const seen = new Set<string>()
      for (let turn = 0; turn < Math.ceil(8 / 3); turn += 1) for (const job of await claim(3)) seen.add(groupOf(job))
      expect([...seen].sort()).toEqual(["-", "t-a", "t-b", "t-c", "t-d", "t-e", "t-f", "t-huge"])
    }, TIMEOUT)

    it("without the setting keeps the plain claim: the requester's scope only, in (priority, run_at, id) order", async () => {
      await driver.reset()
      await enqueue({ tenant: "t-a", n: 2, priority: -1 })
      await enqueue({ tenant: null, n: 2 })
      expect(count(await claim(10, {}, null))).toEqual({ "-": 2 })
      expect(count(await claim(10, { requester: tenantRequester("t-a") }, null))).toEqual({ "t-a": 2 })
    }, TIMEOUT)

    it("crosses tenants only for a system requester: a tenant or platform requester keeps its own scope under fairness", async () => {
      await driver.reset()
      await enqueue({ tenant: "t-a", n: 2 })
      await enqueue({ tenant: "t-b", n: 2 })
      await enqueue({ tenant: null, n: 1 })
      await enqueue({ tenant: null, n: 1, platform: true })
      expect(count(await claim(10, { requester: tenantRequester("t-b") }))).toEqual({ "t-b": 2 })
      expect((await claim(10, { requester: PLATFORM })).map((job) => job.scope)).toEqual(["platform"])
      const system = await claim(10)
      expect(system.map((job) => job.scope).sort()).toEqual(["system", "tenant", "tenant"])
    }, TIMEOUT)

    it("fills the slots with the tenants that have work and keeps priority, run_at and partition order inside each", async () => {
      await driver.reset()
      await enqueue({ tenant: "t-big", n: 3, priority: 2 })
      await enqueue({ tenant: "t-big", n: 1, priority: 0, partition: "p" })
      await enqueue({ tenant: "t-big", n: 2, priority: 1, partition: "p" })
      await enqueue({ tenant: "t-big", n: 6, priority: 1 })
      await enqueue({ tenant: "t-one", n: 1 })
      const jobs = await claim(8)
      expect(count(jobs)).toEqual({ "t-big": 7, "t-one": 1 })
      const big = jobs.filter((job) => job.tenantId === "t-big")
      expect(big.map((job) => job.priority)).toEqual([0, 1, 1, 1, 1, 1, 1])
      expect(big.filter((job) => job.partitionKey === "p")).toHaveLength(1)
      expect(big.map((job) => job.runAt.getTime()).slice(1)).toEqual([...big.map((job) => job.runAt.getTime()).slice(1)].sort((a, b) => a - b))
    }, TIMEOUT)

    it("limits a tenant's live running jobs, and an expired lease gives the slot back", async () => {
      await driver.reset()
      await enqueue({ tenant: "t-a", n: 6 })
      await enqueue({ tenant: "t-b", n: 1 })
      await enqueue({ tenant: null, n: 4 })
      const first = await claim(20, {}, { maxRunningPerTenant: 2 })
      expect(count(first)).toEqual({ "t-a": 2, "t-b": 1, "-": 4 })
      expect(await claim(20, {}, { maxRunningPerTenant: 2 })).toEqual([])
      for (const job of first.filter((job) => job.tenantId === "t-a")) await driver.expireLease(job.id)
      expect(count(await claim(20, {}, { maxRunningPerTenant: 2 }))).toEqual({ "t-a": 2 })
      expect(await liveRunning()).toEqual({ "t-a": 2, "t-b": 1 })
    }, TIMEOUT)

    it("never lifts a tenant over the limit with many dispatchers claiming at once", async () => {
      // A race does not show on every try, so the queue is rebuilt and raced several times.
      for (let trial = 0; trial < 8; trial += 1) {
        await driver.reset()
        for (const tenant of ["t-a", "t-b", "t-c"]) await enqueue({ tenant, n: 12 })
        const taken: string[] = []
        for (let turn = 0; turn < 3; turn += 1) {
          const batches = await Promise.all(["d1", "d2", "d3", "d4", "d5", "d6"].map((workerId) => claim(9, { workerId }, { maxRunningPerTenant: 3 })))
          taken.push(...batches.flat().map((job) => job.id))
          for (const running of Object.values(await liveRunning())) expect(running).toBeLessThanOrEqual(3)
        }
        // A try-lock may make one claimer skip a tenant, but the one holding it serves it: every tenant ends at the limit.
        expect(await liveRunning()).toEqual({ "t-a": 3, "t-b": 3, "t-c": 3 })
        expect(new Set(taken).size).toBe(taken.length)
        expect(taken).toHaveLength(9)
      }
    }, TIMEOUT)

    it("claims no job twice and leaves none behind with concurrent claimers", async () => {
      await driver.reset()
      await enqueue({ tenant: "t-huge", n: 30 })
      for (const tenant of ["t-a", "t-b", "t-c", "t-d", "t-e"]) await enqueue({ tenant, n: 3 })
      await enqueue({ tenant: null, n: 3 })
      const taken: string[] = []
      for (let turn = 0; turn < 60 && taken.length < 48; turn += 1) {
        const batches = await Promise.all(["d1", "d2", "d3", "d4"].map((workerId) => claim(4, { workerId })))
        taken.push(...batches.flat().map((job) => job.id))
      }
      expect(taken).toHaveLength(48)
      expect(new Set(taken).size).toBe(48)
      expect((await driver.dump()).filter((row) => row.status === "pending")).toEqual([])
    }, TIMEOUT)
  })
}
