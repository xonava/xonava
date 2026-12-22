import { DEFAULT_RETENTION_MAX_BATCHES } from "../execution/retentionRunner"
import type { AdminAction, AdminActionName, AdminPruneResult, AdminResult } from "./types"

/** The actions that delete in bounded batches. Each batch is its own operation: its deletes and its audit record commit together or not at all. */
export const PRUNE_ADMIN_ACTIONS: ReadonlySet<AdminActionName> = new Set<AdminActionName>(["jobs.prune", "jobs.prune-progress", "workflows.prune-signals", "outbox.prune", "outbox.prune-table", "workflows.prune-instances", "temporal.prune", "sequence.prune"])

/**
 * Runs a prune as a sequence of one-batch operations, up to the action's `maxBatches`. A failure (an audit write, a store
 * error, a deadline) therefore stops the prune at a batch boundary: every batch before it is committed and audited, the
 * failing batch changed nothing. A failure of the first batch is thrown, since nothing was deleted; a failure after
 * committed batches is reported as the prune's result (`stoppedBy`, the rows deleted so far), because the caller must not
 * believe nothing changed. `runBatch` is the operation pipeline for one batch (authorization, transaction, audit).
 */
export async function runPruneInBatches(args: {
  readonly action: AdminAction
  readonly runBatch: (action: AdminAction) => Promise<AdminResult>
  readonly signal: AbortSignal
  readonly deadline: { readonly expiresAt: Date }
  readonly now: () => Date
}): Promise<AdminPruneResult> {
  const { action, runBatch, signal, deadline, now } = args
  const maxBatches = (action as { readonly maxBatches?: number }).maxBatches ?? DEFAULT_RETENTION_MAX_BATCHES
  const batchAction = { ...action, maxBatches: 1 } as AdminAction
  let target = ""
  let deleted = 0
  let batches = 0
  let undelivered: number | undefined
  const report = (stoppedBy: AdminPruneResult["stoppedBy"], moreRemaining: boolean, error?: string): AdminPruneResult => ({
    target, deleted, batches, moreRemaining, stoppedBy,
    ...(undelivered === undefined ? {} : { undelivered }),
    ...(error === undefined ? {} : { error }),
  })
  for (;;) {
    if (batches > 0) {
      if (signal.aborted) return report("aborted", true)
      if (batches >= maxBatches) return report("batches", true)
      if (now().getTime() >= deadline.expiresAt.getTime()) return report("time", true)
    }
    let batch: AdminPruneResult
    try {
      batch = await runBatch(batchAction) as AdminPruneResult
    } catch (error) {
      if (batches === 0) throw error
      const stoppedBy = signal.aborted ? "aborted" : now().getTime() >= deadline.expiresAt.getTime() ? "time" : "error"
      return report(stoppedBy, stoppedBy !== "error", error instanceof Error ? error.message : String(error))
    }
    target = batch.target
    deleted += batch.deleted
    batches += batch.batches
    if (batch.undelivered !== undefined) undelivered = (undelivered ?? 0) + batch.undelivered
    // A full batch ends as "batches" (its own budget is one); anything else is the prune's own end.
    if (batch.stoppedBy !== "batches") return report(batch.stoppedBy, batch.moreRemaining, batch.error)
  }
}
