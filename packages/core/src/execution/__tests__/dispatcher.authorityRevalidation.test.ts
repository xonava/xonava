import { describe, expect, it, vi } from "vitest"
import { UnavailableError } from "../../domain/errors"
import { dispatchDueJobs } from "../dispatcher"
import { createJobRegistry } from "../jobRegistry"
import type { JobStore, StoredJob } from "../types"
import type { ExecutionAuthorityRevalidator } from "../../security/durableExecutionAuthority"
import { testAuthority } from "./authorityFixtures"
import { createFencingToken, fencingResource } from "../../domain/fencing"
import { asReserved, reserveStartFixture } from "./jobStoreStartFixture"

const SCOPE = { kind: "system", systemKey: "framework" } as const

function setup(maxAttempts: number) {
  const stored: StoredJob = {
    id: "j", jobType: "job", jobVersion: 1, tenantId: null, scope: "system", executionScope: SCOPE, payload: "{}", status: "pending", priority: 0,
    attemptsCompleted: 0, currentAttempt: 1, maxAttempts, runAt: new Date(), nextAttemptAt: null, leaseOwner: "w", leaseExpiresAt: new Date(), claimToken: "claim-1", fence: createFencingToken(fencingResource("job", "j"), "w", "claim-1"),
    idempotencyKey: null, fingerprint: "fp", correlationId: null, lastError: null, resultPayload: null, metadata: null, partitionKey: null, createdAt: new Date(), startedAt: new Date(), completedAt: null,
    authority: testAuthority(SCOPE, { revalidation: { kind: "revalidate-on-run", method: "authorizer" } }),
  }
  const markFailed = vi.fn<JobStore["markFailed"]>(async () => ({ applied: true }))
  const markRetrying = vi.fn<JobStore["markRetrying"]>(async () => ({ applied: true }))
  const markSucceeded = vi.fn<JobStore["markSucceeded"]>(async () => ({ applied: true }))
  const store = {
    enqueue: vi.fn(), getById: vi.fn(), getByCorrelationId: vi.fn(), getLatestPriorScheduleExecution: vi.fn(), getByIdempotencyKey: vi.fn(),
    claimDue: vi.fn(async () => [asReserved(stored)]), renewLease: vi.fn(async () => true), markSucceeded, markRetrying, markFailed, cancel: vi.fn(), findPending: vi.fn(), ...reserveStartFixture(),
  } as unknown as JobStore
  const execute = vi.fn(async () => ({ success: true as const }))
  const registry = createJobRegistry()
  registry.register({ type: "job", version: 1, scope: "system", maxAttempts, retryDelayMs: 1_000, retryBackoffMultiplier: 1, decodePayload: (input) => input as Record<string, unknown>, execute })
  const run = (authorityRevalidator: ExecutionAuthorityRevalidator | undefined, leaseDurationMs = 10_000) =>
    dispatchDueJobs({ store, registry, workerId: "w", leaseDurationMs, claimLimit: 1, requester: { scope: "system" }, ...(authorityRevalidator ? { authorityRevalidator } : {}) })
  return { run, execute, markFailed, markRetrying, markSucceeded }
}

describe("job dispatcher authority revalidation", () => {
  it("runs the handler when the revalidator confirms the authority, and hands it an abort signal", async () => {
    const t = setup(3)
    const revalidate = vi.fn<ExecutionAuthorityRevalidator["revalidate"]>(async () => true)
    await expect(t.run({ revalidate })).resolves.toMatchObject({ succeeded: 1 })
    expect(revalidate.mock.calls[0]![0].signal).toBeInstanceOf(AbortSignal)
    expect(t.execute).toHaveBeenCalledOnce()
  })

  it("dead-letters without running the handler when the revalidator denies or is missing", async () => {
    for (const revalidator of [{ revalidate: async () => false }, { revalidate: async () => { throw new Error("bug") } }, undefined]) {
      const t = setup(3)
      await expect(t.run(revalidator)).resolves.toMatchObject({ deadLettered: 1, retried: 0 })
      expect(t.execute).not.toHaveBeenCalled()
      expect(t.markRetrying).not.toHaveBeenCalled()
      expect(t.markFailed).toHaveBeenCalledWith(expect.objectContaining({ status: "dead_letter" }))
    }
  })

  it("retries, without running the handler, when the revalidator could not answer", async () => {
    const t = setup(3)
    await expect(t.run({ revalidate: async () => { throw new UnavailableError("facts store is down") } })).resolves.toMatchObject({ retried: 1, deadLettered: 0 })
    expect(t.execute).not.toHaveBeenCalled()
    expect(t.markFailed).not.toHaveBeenCalled()
    expect(t.markRetrying).toHaveBeenCalledWith(expect.objectContaining({ jobId: "j", attempt: 1, error: "AUTHORITY_REVALIDATION_UNAVAILABLE: revalidation (authorizer) failed: facts store is down. Fix: check that the authorityRevalidator can reach its source and answers for this authority" }))
  })

  it("dead-letters once the retry budget is spent, so an unavailable revalidator cannot retry forever", async () => {
    const t = setup(1)
    await expect(t.run({ revalidate: async () => { throw new UnavailableError("facts store is down") } })).resolves.toMatchObject({ deadLettered: 1, retried: 0 })
    expect(t.execute).not.toHaveBeenCalled()
    expect(t.markRetrying).not.toHaveBeenCalled()
  })

  it("bounds a revalidator that never answers by half the lease, aborts it, and retries the job", async () => {
    const t = setup(3)
    let seen: AbortSignal | undefined
    const result = await t.run({ revalidate: ({ signal }) => { seen = signal; return new Promise<boolean>(() => undefined) } }, 40)
    expect(result).toMatchObject({ retried: 1, deadLettered: 0 })
    expect(seen?.aborted).toBe(true)
    expect(t.execute).not.toHaveBeenCalled()
    expect(t.markRetrying).toHaveBeenCalledWith(expect.objectContaining({ error: "AUTHORITY_REVALIDATION_UNAVAILABLE: revalidation did not answer in time, so nothing is known about the authority and the work is retried. Fix: make the authorityRevalidator answer faster, or raise its deadline" }))
  })
})
