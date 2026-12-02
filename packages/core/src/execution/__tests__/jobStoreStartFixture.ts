import type { JobStartResult, JobStoreCapabilities, StartJobArgs, StoredJob } from "../types"

const CAPABILITIES: JobStoreCapabilities = { reserveStart: true, atomicTerminalHistory: false }

/** The reservations `asReserved` handed out, by job id, so the fixture's `start` can begin them. */
const reservations = new Map<string, StoredJob>()

/**
 * The reservation a store following the port returns from `claimDue` for `job`: it holds a lease and no attempt (`reserved: true`,
 * one attempt fewer than `job`, no `startedAt`). `job` is the job as the handler should see it once `start` has counted the attempt,
 * so a fake that used to return started jobs only wraps them.
 */
export function asReserved(job: StoredJob): StoredJob {
  const reserved: StoredJob = { ...job, reserved: true, currentAttempt: Math.max(0, job.currentAttempt - 1), startedAt: null }
  reservations.set(job.id, reserved)
  return reserved
}

/**
 * The `start` and `capabilities` members every `JobStore` must carry. `start` begins a reservation handed out by `asReserved`:
 * it counts the attempt (`currentAttempt + 1`) and clears `reserved`, like the real stores.
 */
export function reserveStartFixture(): { start: (args: StartJobArgs) => Promise<JobStartResult>; capabilities: JobStoreCapabilities } {
  return {
    start: async (args) => {
      const reserved = reservations.get(args.jobId)
      if (!reserved) return { applied: false, reason: "fenced-out" }
      return { applied: true, job: { ...reserved, reserved: false, currentAttempt: reserved.currentAttempt + 1, startedAt: args.now ?? new Date(0) } }
    },
    capabilities: CAPABILITIES,
  }
}

/** For fakes that must never start a job (a schedule store's job store, or a dispatcher refused before it claims). */
export function neverStartFixture(): { start: (args: StartJobArgs) => Promise<JobStartResult>; capabilities: JobStoreCapabilities } {
  return {
    start: async () => { throw new Error("start was not expected: this fake store never starts a job") },
    capabilities: CAPABILITIES,
  }
}
