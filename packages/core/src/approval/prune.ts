import { ConfigurationError } from "../domain/errors"
import { Predicate } from "../domain/predicate"
import type { RetentionPrune } from "../execution/retentionRunner"
import { ioArgs, type IoContext } from "../operation/deadline"
import type { PersistenceProvider } from "../persistence/provider"
import { APPROVAL_DECISION_ENTITY, APPROVAL_ENTITY, type ApprovalDecisionRecord, type ApprovalRecord } from "./records"

/** One batch binds its ids in one statement, and D1 allows 100 values. */
const MAX_PRUNE_LIMIT = 90

/**
 * Deletes proposals that closed (rejected, withdrawn, applied) or expired more than `olderThanMs` ago, with their decisions.
 * A pending or approved proposal that has not expired is never selected. Audit records are not touched. Give it the unscoped
 * provider, outside any operation.
 */
export function approvalRetentionPrune(persistence: PersistenceProvider, options: { readonly olderThanMs: number; readonly limit?: number; readonly name?: string; readonly now?: () => number }): RetentionPrune {
  const limit = options.limit ?? MAX_PRUNE_LIMIT
  if (!Number.isSafeInteger(options.olderThanMs) || options.olderThanMs < 1) throw new ConfigurationError("Approval prune olderThanMs must be a positive whole number of milliseconds. Fix: say how long closed proposals are kept.")
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > MAX_PRUNE_LIMIT) throw new ConfigurationError(`Approval prune limit must be from 1 to ${MAX_PRUNE_LIMIT}. Fix: lower the limit, or omit it.`)
  const now = options.now ?? Date.now
  type Deleting = { deleteWhere(filter: ReturnType<typeof Predicate.in>, options?: undefined, io?: IoContext): Promise<{ deletedCount: number }> }
  return {
    name: options.name ?? "approvals",
    limit,
    async run(batch: number, io?: IoContext) {
      const cutoff = now() - options.olderThanMs
      const proposals = persistence.repository<ApprovalRecord, string>(APPROVAL_ENTITY)
      // Two queries, so each one is a range of its own index.
      const select = async (statuses: string[], field: string, take: number) => (await proposals.findMany({
        filter: Predicate.and(Predicate.in("status", statuses), Predicate.lt(field, cutoff)), pagination: { kind: "offset", page: 1, pageSize: take },
      }, ...ioArgs(io))).rows.map((row) => row.id)
      const ids = await select(["rejected", "withdrawn", "applied"], "closedAtMs", batch)
      if (ids.length < batch) ids.push(...await select(["pending", "approved"], "expiresAtMs", batch - ids.length))
      if (ids.length === 0) return { deleted: 0 }
      // Decisions first: a crash between the two leaves a closed proposal that the next run selects again.
      await (persistence.repository<ApprovalDecisionRecord, string>(APPROVAL_DECISION_ENTITY) as unknown as Deleting).deleteWhere(Predicate.in("approvalId", ids), undefined, ...ioArgs(io))
      const { deletedCount } = await (proposals as unknown as Deleting).deleteWhere(Predicate.in("id", ids), undefined, ...ioArgs(io))
      return { deleted: deletedCount }
    },
  }
}
