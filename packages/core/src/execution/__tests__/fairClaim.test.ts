import { describe, expect, it, vi } from "vitest"
import { ConfigurationError } from "../../domain"
import {
  FairClaimCursors, MAX_FAIR_CURSORS, MAX_FAIR_ROUNDS, claimFairly, fairClaim, fairClaimReachesTenants, fairCursorKey, fairQuotas, validateJobClaimFairness,
  type FairClaimDriver, type FairGroup,
} from "../fairClaim"
import { dispatchDueJobs } from "../dispatcher"
import { createJobRegistry } from "../jobRegistry"
import type { ClaimDueJobsArgs, JobStore, StoredJob } from "../types"
import { reserveStartFixture } from "./jobStoreStartFixture"

const rank = (group: FairGroup): string => (group === null ? "" : `.${group}`)

/** A queue of job ids per group; `claimGroup` takes the first ids of one group. */
function queue(backlog: ReadonlyArray<readonly [FairGroup, number]>) {
  const jobs = new Map<FairGroup, string[]>(backlog.map(([group, count]) => [group, Array.from({ length: count }, (_, index) => `${group ?? "-"}${index}`)]))
  const calls: Array<readonly [FairGroup, number]> = []
  const driver: FairClaimDriver = {
    nextGroup: async (after, through) => [...jobs.keys()].filter((group) => jobs.get(group)!.length > 0)
      .sort((a, b) => (rank(a) < rank(b) ? -1 : 1))
      .find((group) => (after === undefined || rank(group) > rank(after)) && (through === undefined || rank(group) <= rank(through))),
    claimGroup: async (group, quota) => {
      calls.push([group, quota])
      return jobs.get(group)!.splice(0, quota).map((id) => ({ id }) as StoredJob)
    },
  }
  return { driver, jobs, calls }
}
const ids = (result: { jobs: readonly StoredJob[] }): string[] => result.jobs.map((job) => job.id)

describe("validateJobClaimFairness", () => {
  it("returns a frozen copy of the setting", () => {
    const input = { maxRunningPerTenant: 3 }
    const out = validateJobClaimFairness(input)
    expect(out).toEqual(input)
    expect(out).not.toBe(input)
    expect(Object.isFrozen(out)).toBe(true)
    expect(validateJobClaimFairness({})).toEqual({})
    expect(validateJobClaimFairness({ maxRunningPerTenant: 1 })).toEqual({ maxRunningPerTenant: 1 })
  })

  it.each([undefined, null, true, 1, "x", []])("refuses %s as the setting", (value) => {
    expect(() => validateJobClaimFairness(value)).toThrow(/fairness must be an object/)
    expect(() => validateJobClaimFairness(value)).toThrow(ConfigurationError)
  })

  it("refuses an unknown setting, so a typo never claims without a limit", () => {
    expect(() => validateJobClaimFairness({ maxRunningPerTenat: 2 })).toThrow(/no setting 'maxRunningPerTenat'/)
  })

  it.each([0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, "2", null])("refuses the limit %s", (limit) => {
    expect(() => validateJobClaimFairness({ maxRunningPerTenant: limit })).toThrow(/positive safe integer/)
  })
})

describe("the ring", () => {
  it("shares slots evenly, the remainder to the first groups", () => {
    expect(fairQuotas(10, 3)).toEqual([4, 3, 3])
    expect(fairQuotas(6, 3)).toEqual([2, 2, 2])
    expect(fairQuotas(5, 3)).toEqual([2, 2, 1])
    expect(fairQuotas(3, 3)).toEqual([1, 1, 1])
  })

  it("starts after the cursor, wraps, includes the cursor's group last and never repeats a group", async () => {
    const make = () => queue([["c", 9], [null, 9], ["a", 9], ["b", 9]])
    const from = async (cursor: FairGroup | undefined, limit: number) => (await fairClaim(make().driver, { limit, cursor })).offered
    expect(await from(undefined, 10)).toEqual([null, "a", "b", "c"])
    expect(await from(null, 10)).toEqual(["a", "b", "c", null])
    expect(await from("b", 10)).toEqual(["c", null, "a", "b"])
    expect(await from("b", 2)).toEqual(["c", null])
    expect(await from("c", 2)).toEqual([null, "a"])
    expect(await from("zz", 10)).toEqual([null, "a", "b", "c"])
  })

  it("moves the cursor to the last group offered and keeps it when nothing is due", async () => {
    expect((await fairClaim(queue([["a", 1], ["b", 1]]).driver, { limit: 1, cursor: undefined })).cursor).toBe("a")
    const empty = await fairClaim(queue([]).driver, { limit: 3, cursor: "q" })
    expect(empty).toEqual({ jobs: [], cursor: "q", offered: [] })
    expect((await fairClaim(queue([[null, 1]]).driver, { limit: 3, cursor: "q" })).cursor).toBeNull()
  })

  it("offers every group a share within ceil(groups / limit) claims", async () => {
    const groups: FairGroup[] = [null, ...Array.from({ length: 10 }, (_, index) => `t${index}`)]
    for (const limit of [1, 2, 3, 4, 11]) {
      const q = queue(groups.map((group) => [group, 100] as const))
      let cursor: FairGroup | undefined = "t4"
      const seen = new Set<FairGroup>()
      for (let turn = 0; turn < Math.ceil(groups.length / limit); turn += 1) {
        const result = await fairClaim(q.driver, { limit, cursor })
        for (const group of result.offered) seen.add(group)
        expect(result.jobs).toHaveLength(limit)
        cursor = result.cursor
      }
      expect(seen.size).toBe(groups.length)
    }
  })

  it("hands the slots a group cannot use to the groups that used theirs", async () => {
    const q = queue([["a", 20], ["b", 1], ["c", 20]])
    const result = await fairClaim(q.driver, { limit: 9, cursor: undefined })
    expect(q.calls).toEqual([["a", 3], ["b", 3], ["c", 3], ["a", 1], ["c", 1]])
    expect(ids(result)).toEqual(["a0", "b0", "c0", "a1", "c1", "a2", "c2", "a3", "c3"])
  })

  it("stops when every slot is filled or no group used all of its share", async () => {
    const full = queue([["a", 20], ["b", 20]])
    await fairClaim(full.driver, { limit: 4, cursor: undefined })
    expect(full.calls).toEqual([["a", 2], ["b", 2]])
    const dry = queue([["a", 1], ["b", 1]])
    expect(ids(await fairClaim(dry.driver, { limit: 8, cursor: undefined }))).toEqual(["a0", "b0"])
    expect(dry.calls).toEqual([["a", 4], ["b", 4]])
  })

  it(`runs at most ${MAX_FAIR_ROUNDS} rounds`, async () => {
    // Each round one more group runs dry, so a fifth round would still find work.
    const q = queue([["a", 1], ["b", 21], ["c", 25], ["d", 26], ["e", 500]])
    const result = await fairClaim(q.driver, { limit: 100, cursor: undefined })
    expect(q.calls.filter(([group]) => group === "e")).toHaveLength(MAX_FAIR_ROUNDS)
    expect(result.jobs).toHaveLength(99)
  })

  it("claims only the groups prepare returns, but moves past every group it offered", async () => {
    const q = queue([["a", 5], ["b", 5], ["c", 5]])
    const prepare = vi.fn(async (groups: readonly FairGroup[]) => groups.filter((group) => group !== "c"))
    const result = await fairClaim({ ...q.driver, prepare }, { limit: 6, cursor: undefined })
    expect(prepare).toHaveBeenCalledWith(["a", "b", "c"])
    expect(ids(result)).toEqual(["a0", "b0", "a1", "b1", "a2", "b2"])
    expect(result.cursor).toBe("c")
  })
})

describe("claimFairly", () => {
  const args: ClaimDueJobsArgs = { limit: 1, workerId: "w", leaseDurationMs: 1, requester: { scope: "system" } }

  it("moves the cursor only when the claim returned", async () => {
    const cursors = new FairClaimCursors()
    const q = queue([["a", 5], ["b", 5]])
    const run = (options: { limit: number; cursor: FairGroup | undefined }) => fairClaim(q.driver, options)
    expect((await claimFairly(cursors, args, run)).map((job) => job.id)).toEqual(["a0"])
    await expect(claimFairly(cursors, args, async () => { throw new Error("rolled back") })).rejects.toThrow("rolled back")
    expect((await claimFairly(cursors, args, run)).map((job) => job.id)).toEqual(["b0"])
  })

  it("keeps one ring per worker and requester", () => {
    const keys = [
      fairCursorKey({ workerId: "w", requester: { scope: "system" } }),
      fairCursorKey({ workerId: "v", requester: { scope: "system" } }),
      fairCursorKey({ workerId: "w", requester: { scope: "platform", actorId: "p" } }),
      fairCursorKey({ workerId: "w", requester: { scope: "tenant", tenantId: "a", actorId: "p" } }),
      fairCursorKey({ workerId: "w", requester: { scope: "tenant", tenantId: "b", actorId: "p" } }),
    ]
    expect(new Set(keys).size).toBe(keys.length)
  })

  it(`remembers at most ${MAX_FAIR_CURSORS} rings and forgets the least recently used`, () => {
    const cursors = new FairClaimCursors()
    for (let index = 0; index < MAX_FAIR_CURSORS; index += 1) cursors.set(`k${index}`, "t")
    cursors.set("k0", "again")
    cursors.set("more", null)
    expect(cursors.get("k0")).toBe("again")
    expect(cursors.get("k1")).toBeUndefined()
    expect(cursors.get("k2")).toBe("t")
    expect(cursors.get("more")).toBeNull()
  })

  it("reaches other tenants only for a system requester", () => {
    expect(fairClaimReachesTenants({ scope: "system" })).toBe(true)
    expect(fairClaimReachesTenants({ scope: "platform", actorId: "p" })).toBe(false)
    expect(fairClaimReachesTenants({ scope: "tenant", tenantId: "a", actorId: "p" })).toBe(false)
  })
})

describe("the dispatcher", () => {
  const store = (capabilities: object) => {
    const claimDue = vi.fn(async (_args: ClaimDueJobsArgs) => [])
    return { claimDue, store: { ...reserveStartFixture(), capabilities, claimDue } as unknown as JobStore }
  }
  const dispatch = (jobStore: JobStore, extra: object) => dispatchDueJobs({ store: jobStore, registry: createJobRegistry(), workerId: "w", leaseDurationMs: 1000, claimLimit: 2, requester: { scope: "system" }, ...extra })

  it("passes the setting to the claim, and nothing when it is not set", async () => {
    const fair = store({ reserveStart: true, atomicTerminalHistory: false, tenantFairness: true })
    await dispatch(fair.store, { fairness: { maxRunningPerTenant: 2 } })
    expect(fair.claimDue.mock.calls[0]![0].fairness).toEqual({ maxRunningPerTenant: 2 })
    await dispatch(fair.store, {})
    expect("fairness" in fair.claimDue.mock.calls[1]![0]).toBe(false)
  })

  it("refuses a store that does not implement fair claims instead of claiming unfairly", async () => {
    const plain = store({ reserveStart: true, atomicTerminalHistory: false })
    await expect(dispatch(plain.store, { fairness: {} })).rejects.toThrow(/tenantFairness/)
    expect(plain.claimDue).not.toHaveBeenCalled()
    await dispatch(plain.store, {})
    expect(plain.claimDue).toHaveBeenCalledOnce()
  })

  it("refuses an invalid setting before it claims", async () => {
    const fair = store({ reserveStart: true, atomicTerminalHistory: false, tenantFairness: true })
    await expect(dispatch(fair.store, { fairness: { maxRunningPerTenant: 0 } })).rejects.toThrow(ConfigurationError)
    expect(fair.claimDue).not.toHaveBeenCalled()
  })
})
