import { expect } from "vitest"
import type { JobRequester, JobStore } from "@xonava/core/execution"
import { authorityFor } from "./executionAuthority.js"

/** `queueStats` of one job store over pending and retrying jobs, its tenant reach and its limit. */
export async function assertQueueStatsCountsDueRetries(store: JobStore, prefix: string): Promise<void> {
  const [one, two] = [`${prefix}-t1`, `${prefix}-t2`]
  const tenant = (tenantId: string): JobRequester => ({ scope: "tenant", tenantId, actorId: "worker" })
  const system: JobRequester = { scope: "system" }
  const now = Date.now()
  const at = (seconds: number) => new Date(now + seconds * 1000)
  const enqueue = (tenantId: string, runAt: Date) => {
    const scope = { kind: "tenant", tenantId } as const
    return store.enqueue({ requester: tenant(tenantId), job: { executionScope: scope, jobType: `${prefix}.queued`, jobVersion: 1, payload: {}, runAt }, authority: authorityFor(scope) })
  }
  /** Takes the only claimable job of the tenant through one failed attempt. */
  const retryAt = async (runAt: Date, nextAttemptAt: Date) => {
    const { id } = await enqueue(one, runAt)
    const claimed = await store.claimDue({ requester: tenant(one), workerId: "w", limit: 1, leaseDurationMs: 60_000 })
    expect(claimed.map((job) => job.id)).toEqual([id])
    const fence = claimed[0]!.fence!
    expect(await store.start({ jobId: id, fence })).toMatchObject({ applied: true })
    expect(await store.markRetrying({ jobId: id, fence, attempt: 1, nextAttemptAt, error: "again" })).toMatchObject({ applied: true })
  }
  const read = async (requester: JobRequester, limit: number, reach?: "all-tenants") => {
    const stats = await store.queueStats!({ requester, limit, now: at(0), ...(reach === undefined ? {} : { reach }) })
    // Whole seconds, so a column that keeps milliseconds or microseconds reads the same.
    return { depth: stats.depth, oldest: stats.oldestDueAt === null ? null : Math.round((stats.oldestDueAt.getTime() - now) / 1000) }
  }

  // Not due yet: neither its old run time nor its status makes it waiting.
  await retryAt(at(-200), at(3600))
  expect(await read(tenant(one), 10)).toEqual({ depth: 0, oldest: null })
  // Due again: waiting since its next attempt, not since its first run time.
  await retryAt(at(-100), at(-30))
  expect(await read(tenant(one), 10)).toEqual({ depth: 1, oldest: -30 })

  await enqueue(one, at(-10))
  await enqueue(one, at(3600))
  await enqueue(two, at(-90))
  expect(await read(tenant(one), 10)).toEqual({ depth: 2, oldest: -30 })
  expect(await read(tenant(two), 10)).toEqual({ depth: 1, oldest: -90 })
  expect(await read(system, 10)).toEqual({ depth: 0, oldest: null })
  expect(await read(system, 10, "all-tenants")).toEqual({ depth: 3, oldest: -90 })
  expect(await read(system, 2, "all-tenants")).toEqual({ depth: 2, oldest: -90 })
  expect(await read(tenant(one), 1)).toEqual({ depth: 1, oldest: -30 })
  await expect(store.queueStats!({ requester: tenant(one), limit: 10, reach: "all-tenants" })).rejects.toThrow()
  for (const limit of [0, 10_001, 1.5]) await expect(store.queueStats!({ requester: tenant(one), limit })).rejects.toThrow("limit")
}
