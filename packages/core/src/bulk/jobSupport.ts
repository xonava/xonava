import { ConfigurationError, FrameworkCoreError } from "../domain/errors"
import type { JobExecutionContext, JobResult, JobStore, StoredJob } from "../execution/types"
import type { JobProgressPort } from "../execution/jobProgress"
import type { DurableExecutionAuthorityV1 } from "../security/durableExecutionAuthority"

export interface BulkJobStores {
  readonly jobs: Pick<JobStore, "getById">
  readonly progress: JobProgressPort
}

/** A reason the whole job stops for good. The message starts with a stable code. */
export class BulkJobError extends Error {
  readonly kind = "permanent" as const
  constructor(readonly code: string, message: string) {
    super(`${code}: ${message}`)
    this.name = "BulkJobError"
  }
}

export function failed(code: string, message: string, data?: Record<string, unknown>): JobResult {
  return { success: false, error: new BulkJobError(code, message), ...(data ? { data } : {}) }
}

/** Turns an error into a job result: a refusal of the input is permanent, anything else is retried from the checkpoint. */
export function toJobResult(error: unknown): JobResult {
  if (error instanceof BulkJobError) return { success: false, error }
  if (error instanceof FrameworkCoreError && !error.retryable && error.code === "VALIDATION_ERROR") {
    const code = (error as { bulkCode?: string }).bulkCode ?? (error.message.startsWith("The source file") ? "BULK_SOURCE_CHANGED" : "BULK_INVALID")
    return failed(code, error.message)
  }
  throw error
}

export interface BulkClaim<TCheckpoint> {
  checkpoint: TCheckpoint
  readonly authority: DurableExecutionAuthorityV1
  /** Saves the checkpoint under the claim's fence; a worker that lost the job cannot. */
  save(): Promise<void>
  /** False when the job was cancelled or taken over. */
  live(): Promise<boolean>
}

/** Binds one attempt of a job to its claim, so every saved checkpoint is fenced. */
export async function openBulkClaim<TCheckpoint extends object>(stores: BulkJobStores, context: JobExecutionContext, empty: () => TCheckpoint): Promise<BulkClaim<TCheckpoint>> {
  const requester = context.executionScope.kind === "tenant"
    ? { scope: "tenant" as const, tenantId: context.executionScope.tenantId, actorId: context.authority.identity.actor.id }
    : { scope: "system" as const }
  const read = (): Promise<StoredJob | null> => stores.jobs.getById({ id: context.jobId, requester })
  const job = await read()
  const fence = job?.fence
  if (!job || !fence || job.currentAttempt !== context.attempt) throw new ConfigurationError("The bulk job has no live claim for this attempt, so it is not run. Fix: run it through the job dispatcher.")
  const stored = await stores.progress.read(context.jobId)
  let sequence = stored?.sequence ?? 0
  const claim: BulkClaim<TCheckpoint> = {
    checkpoint: (stored?.checkpoint as TCheckpoint | undefined) ?? empty(),
    authority: context.authority.authority,
    async save() {
      context.signal?.throwIfAborted()
      const written = await stores.progress.write({ jobId: context.jobId, attempt: context.attempt, fence }, sequence, { checkpoint: claim.checkpoint as Record<string, unknown> })
      sequence = written.sequence
    },
    async live() {
      const current = await read()
      return current !== null && current.status === "running" && current.currentAttempt === context.attempt && current.claimToken === job.claimToken
    },
  }
  return claim
}
