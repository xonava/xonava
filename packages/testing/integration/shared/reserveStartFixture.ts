import type { JobStore } from "@xonava/core/execution"

/**
 * What the reserve/start race and crash suites need from a real database: a job store, and raw access to the one thing a
 * store cannot show about itself (the stored row), so they can also forge the states a killed or older process leaves behind.
 */
export interface ReserveStartRawRow {
  status: string
  attempts: number
  startedAt: number | null
  claimToken: string | null
  leaseOwner: string | null
  leaseExpiresAt: number | null
  lastError: string | null
}

export interface ReserveStartFixture {
  readonly label: string
  readonly store: JobStore
  /** Whether terminal history is atomic with the transition for this store configuration. */
  readonly historyRequired: boolean
  /** The reason text a claim records when it dead-letters an exhausted expired lease. */
  readonly expiredFinalAttemptError: string
  reset(): Promise<void>
  /** Rewrites the lease so it expired an hour ago on the DATABASE clock. */
  expireLease(jobId: string): Promise<void>
  row(jobId: string): Promise<ReserveStartRawRow>
  /** Terminal and retry history rows of the job, oldest first. */
  history(jobId: string): Promise<{ attempt: number; workerId: string; status: string }[]>
  /**
   * Rewrites a job as a release without reserve/start left it: running with its attempt already counted at claim time
   * (started_at set), a live hour-long lease and the given token and worker.
   */
  forceLegacyClaim(jobId: string, workerId: string, claimToken: string, attempts: number): Promise<void>
  close(): Promise<void>
}
