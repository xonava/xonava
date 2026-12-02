import { fencingTokensEqual, type FencingToken } from "@xonava/core/domain"
import type { JobStore, StoredJob } from "@xonava/core/execution"
import { jobFence } from "../src/fence-fixtures"

const fenceOf = (job: Pick<StoredJob, "id" | "leaseOwner" | "claimToken">): FencingToken | null => (job.leaseOwner !== null && job.claimToken !== null ? jobFence(job.id, job.leaseOwner, job.claimToken) : null)
const holds = (job: Pick<StoredJob, "id" | "leaseOwner" | "claimToken">, fence: FencingToken): boolean => { const live = fenceOf(job); return live !== null && fencingTokensEqual(live, fence) }

export function createMemoryJobStore(): Omit<JobStore, "start" | "capabilities"> {
  const jobs = new Map<string, StoredJob>()
  let nextId = 0
  let nextToken = 0
  const requesterTenant = (requester: { scope: string; tenantId?: string }) => requester.scope === "tenant" ? requester.tenantId ?? null : null
  const store: Omit<JobStore, "start" | "capabilities"> = {
    enqueue: async ({ requester, job }: Parameters<JobStore["enqueue"]>[0]) => {
      const id = `job-${++nextId}`
      const stored: StoredJob = {
        id, jobType: job.jobType, jobVersion: job.jobVersion,
        tenantId: job.executionScope.kind === "tenant" ? job.executionScope.tenantId : null,
        scope: job.executionScope.kind, executionScope: job.executionScope,
        payload: JSON.stringify(job.payload), status: "pending",
        priority: job.priority ?? 0, attemptsCompleted: 0, currentAttempt: 0, maxAttempts: job.maxAttempts ?? 3, runAt: job.runAt ?? new Date(0), nextAttemptAt: null,
        partitionKey: job.partitionKey ?? null,
        leaseOwner: null, leaseExpiresAt: null, claimToken: null, fence: null, idempotencyKey: job.idempotencyKey ?? null, fingerprint: "memory-contract-v1", correlationId: job.correlationId ?? null,
        lastError: null, resultPayload: null, metadata: job.metadata ?? null, createdAt: new Date(), startedAt: null, completedAt: null,
      }
      if (requesterTenant(requester) !== null && requesterTenant(requester) !== stored.tenantId) throw new Error("tenant mismatch")
      jobs.set(id, stored)
      return stored
    },
    getById: async ({ id }) => jobs.get(id) ?? null,
    getByCorrelationId: async ({ correlationId }) => [...jobs.values()].filter((job) => job.correlationId === correlationId),
    getLatestPriorScheduleExecution: async ({ scheduleId, beforeOccurrence, requester }) => {
      const correlationId = `sched:${scheduleId}`
      const requesterTenant = (r: { scope: string; tenantId?: string }) => r.scope === "tenant" ? r.tenantId ?? null : null
      const scope = requester.scope
      const tenantId = requesterTenant(requester)
      const prior = [...jobs.values()]
        .filter((job) => job.correlationId === correlationId && job.scope === scope && (tenantId === null || job.tenantId === tenantId) && job.runAt.getTime() < beforeOccurrence.getTime())
        .sort((a, b) => b.runAt.getTime() - a.runAt.getTime())[0]
      return prior ?? null
    },
    getByIdempotencyKey: async ({ key }) => [...jobs.values()].find((job) => job.idempotencyKey === key) ?? null,
    claimDue: async ({ workerId, leaseDurationMs, now = new Date() }) => {
      const job = [...jobs.values()].find((candidate) => (candidate.status === "pending" || candidate.status === "retrying" || (candidate.status === "running" && (candidate.leaseExpiresAt?.getTime() ?? 0) <= now.getTime())))
      if (!job) return []
      job.status = "running"
      job.currentAttempt += 1
      job.leaseOwner = workerId
      job.claimToken = `claim-${++nextToken}`
      job.leaseExpiresAt = new Date(now.getTime() + leaseDurationMs)
      return [{ ...job, fence: fenceOf(job) }]
    },
    renewLease: async ({ jobId, fence, extendByMs }) => {
      const job = jobs.get(jobId)
      if (!job || job.status !== "running" || !holds(job, fence)) return false
      job.leaseExpiresAt = new Date(Date.now() + extendByMs)
      return true
    },
    markSucceeded: async ({ jobId, fence, attempt, result }) => {
      const job = jobs.get(jobId)
      if (!job || job.status !== "running" || !holds(job, fence) || job.currentAttempt !== attempt) return { applied: false, reason: "fenced-out" as const }
      job.status = "succeeded"
      job.resultPayload = result ? JSON.stringify(result) : null
      return { applied: true }
    },
    markRetrying: async () => ({ applied: false, reason: "fenced-out" as const }),
    markFailed: async () => ({ applied: false, reason: "fenced-out" as const }),
    cancel: async () => ({ applied: false, reason: "fenced-out" as const }),
    findPending: async () => [],
  }
  return store
}

/** A caller-clocked in-memory store that follows the reserve/start port: claimDue reserves, start counts the attempt. */
export function createReservingMemoryJobStore(): JobStore & { advance(ms: number): void; reset(): void } {
  const jobs = new Map<string, StoredJob>()
  let nextId = 0
  let nextToken = 0
  let clock = 0
  const view = (job: StoredJob): StoredJob => {
    const reserved = job.status === "running" && job.startedAt === null
    return { ...job, fence: fenceOf(job), reserved, attemptsCompleted: reserved ? job.currentAttempt : Math.max(0, job.currentAttempt - 1) }
  }
  const live = (job: StoredJob | undefined, fence: FencingToken): job is StoredJob =>
    job !== undefined && job.status === "running" && holds(job, fence) && (job.leaseExpiresAt?.getTime() ?? 0) > clock
  const finish = (job: StoredJob, status: StoredJob["status"]): void => {
    Object.assign(job, { status, leaseOwner: null, claimToken: null, leaseExpiresAt: null, completedAt: status === "retrying" ? null : new Date(clock) })
  }
  const store: JobStore & { advance(ms: number): void; reset(): void } = {
    ...createMemoryJobStore(),
    advance: (ms: number) => { clock += ms },
    reset: () => { jobs.clear(); clock = 0 },
    capabilities: { reserveStart: true, atomicTerminalHistory: false },
    enqueue: async ({ job }) => {
      const id = `job-${++nextId}`
      const stored: StoredJob = {
        id, jobType: job.jobType, jobVersion: job.jobVersion, tenantId: null, scope: job.executionScope.kind, executionScope: job.executionScope, payload: JSON.stringify(job.payload), status: "pending",
        priority: 0, attemptsCompleted: 0, currentAttempt: 0, maxAttempts: job.maxAttempts ?? 3, runAt: job.runAt ?? new Date(0), nextAttemptAt: job.runAt ?? new Date(0), partitionKey: null,
        leaseOwner: null, leaseExpiresAt: null, claimToken: null, fence: null, idempotencyKey: null, fingerprint: "memory-reserve-v1", correlationId: null,
        lastError: null, resultPayload: null, metadata: null, createdAt: new Date(0), startedAt: null, completedAt: null,
      }
      jobs.set(id, stored)
      return view(stored)
    },
    getById: async ({ id }) => (jobs.has(id) ? view(jobs.get(id)!) : null),
    claimDue: async ({ workerId, leaseDurationMs, now = new Date() }) => {
      clock = Math.max(clock, now.getTime())
      const job = [...jobs.values()].find((candidate) => candidate.currentAttempt < (candidate.maxAttempts ?? 3) && (
        ((candidate.status === "pending" || candidate.status === "retrying") && (candidate.nextAttemptAt?.getTime() ?? 0) <= now.getTime())
        || (candidate.status === "running" && (candidate.leaseExpiresAt?.getTime() ?? 0) <= now.getTime())))
      if (!job) return []
      Object.assign(job, { status: "running", leaseOwner: workerId, claimToken: `claim-${++nextToken}`, leaseExpiresAt: new Date(now.getTime() + leaseDurationMs), startedAt: null, nextAttemptAt: null })
      return [view(job)]
    },
    start: async ({ jobId, fence, now }) => {
      const job = jobs.get(jobId)
      if (!live(job, fence)) return { applied: false, reason: "fenced-out" }
      if (job.startedAt !== null) return { applied: false, reason: "INVALID_STATE" }
      Object.assign(job, { currentAttempt: job.currentAttempt + 1, startedAt: now ?? new Date(clock) })
      return { applied: true, job: view(job) }
    },
    renewLease: async ({ jobId, fence, extendByMs }) => {
      const job = jobs.get(jobId)
      if (!live(job, fence)) return false
      job.leaseExpiresAt = new Date(clock + extendByMs)
      return true
    },
    markSucceeded: async ({ jobId, fence, attempt }) => {
      const job = jobs.get(jobId)
      if (!live(job, fence) || job.startedAt === null || job.currentAttempt !== attempt) return { applied: false, reason: "fenced-out" as const }
      finish(job, "succeeded")
      return { applied: true }
    },
    markRetrying: async ({ jobId, fence, attempt, nextAttemptAt, error }) => {
      const job = jobs.get(jobId)
      if (!live(job, fence) || job.startedAt === null || job.currentAttempt !== attempt || attempt >= (job.maxAttempts ?? 3)) return { applied: false, reason: "fenced-out" as const }
      Object.assign(job, { nextAttemptAt, lastError: error })
      finish(job, "retrying")
      return { applied: true }
    },
    markFailed: async ({ jobId, fence, attempt, status, error }) => {
      const job = jobs.get(jobId)
      if (!live(job, fence) || job.startedAt === null || job.currentAttempt !== attempt) return { applied: false, reason: "fenced-out" as const }
      job.lastError = error
      finish(job, status)
      return { applied: true }
    },
    release: async ({ jobId, fence, nextAttemptAt, reason }) => {
      const job = jobs.get(jobId)
      if (!live(job, fence)) return { applied: false, reason: "fenced-out" as const }
      Object.assign(job, { currentAttempt: job.startedAt !== null ? Math.max(0, job.currentAttempt - 1) : job.currentAttempt, nextAttemptAt, lastError: reason })
      finish(job, "retrying")
      return { applied: true }
    },
    cancel: async ({ jobId }) => {
      const job = jobs.get(jobId)
      if (!job || ["succeeded", "failed", "dead_letter", "cancelled"].includes(job.status)) return { applied: false, reason: "INVALID_STATE" as const }
      finish(job, "cancelled")
      return { applied: true }
    },
  }
  return store
}

