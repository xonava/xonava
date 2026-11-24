import type { JobStartResult, JobStoreCapabilities, StartJobArgs } from "../types"

/**
 * The `start` and `capabilities` members every `JobStore` must carry. For fakes whose `claimDue` returns started (non-reserved)
 * jobs: `start` is never expected to run, so it fails loudly instead of pretending to start a reservation.
 */
export function reserveStartFixture(): { start: (args: StartJobArgs) => Promise<JobStartResult>; capabilities: JobStoreCapabilities } {
  return {
    start: async () => { throw new Error("start was not expected: this fake store returns non-reserved jobs") },
    capabilities: { reserveStart: true, atomicTerminalHistory: false },
  }
}
