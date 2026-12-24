import { ConfigurationError } from "../domain/errors"
import { MAX_DUE_DELIVERY_LIMIT, type ListDueDeliveriesArgs } from "../events/durability/delivery"
import type { OutboxDeliveryRecord } from "../events/durability/outboxStore"
import type { JobRequester, JobStore } from "../execution/types"
import type { WorkflowStore } from "../workflow/store"
import { METRIC_LABELS, METRIC_NAMES, recordMetric, type MetricsPort } from "./metrics"

/** What waits in one queue. */
export interface QueueStats {
  /** Items due and not yet taken, counted up to the limit of the call: equal to the limit means "at least this many". */
  readonly depth: number
  /** When the longest-waiting counted item became due; `null` for an empty queue. */
  readonly oldestDueAt: Date | null
}

export const DEFAULT_QUEUE_STATS_LIMIT = 1000
export const MAX_QUEUE_STATS_LIMIT = 10_000

/** A store's `queueStats` from the due times it read, each list at most `limit` long. */
export function summarizeQueue(due: readonly Date[], limit: number): QueueStats {
  let oldest: Date | null = null
  for (const at of due) if (oldest === null || at.getTime() < oldest.getTime()) oldest = at
  return { depth: Math.min(due.length, limit), oldestDueAt: oldest }
}

export function assertQueueStatsLimit(limit: number): void {
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > MAX_QUEUE_STATS_LIMIT) throw new ConfigurationError(`Queue statistics limit must be an integer from 1 to ${MAX_QUEUE_STATS_LIMIT}. Fix: pass a limit in range.`)
}

export interface CollectQueueMetricsArgs {
  readonly metrics: MetricsPort
  /** The job queue, read with the dispatcher's requester and reach. */
  readonly jobs?: { readonly store: Pick<JobStore, "queueStats">; readonly requester: JobRequester; readonly reach?: "all-tenants" }
  readonly workflows?: { readonly store: Pick<WorkflowStore, "queueStats"> }
  /** The delivery store the relay reads with `listDue`; its count stops at `MAX_DUE_DELIVERY_LIMIT`. */
  readonly outbox?: { readonly store: { listDue?(args: ListDueDeliveriesArgs): Promise<readonly OutboxDeliveryRecord[]> } }
  /** Items counted per queue at most (default `DEFAULT_QUEUE_STATS_LIMIT`). */
  readonly limit?: number
  readonly now?: Date
}

export type QueueMetricsSnapshot = Readonly<Partial<Record<"jobs" | "workflows" | "outbox", QueueStats>>>

/**
 * Reads how much waits in each given queue and how old the oldest item is, and records `xonava.queue.depth` and
 * `xonava.queue.oldest_age`. The application calls it on its own interval; nothing else does. Each read is bounded by `limit`
 * and served by an index. Throws what a store throws, and refuses a store that cannot answer.
 */
export async function collectQueueMetrics(args: CollectQueueMetricsArgs): Promise<QueueMetricsSnapshot> {
  const limit = args.limit ?? DEFAULT_QUEUE_STATS_LIMIT
  assertQueueStatsLimit(limit)
  const now = args.now ?? new Date()
  const snapshot: Partial<Record<"jobs" | "workflows" | "outbox", QueueStats>> = {}
  if (args.jobs !== undefined) {
    const { store, requester, reach } = args.jobs
    if (!store.queueStats) throw missing("job store", "queueStats")
    snapshot.jobs = await store.queueStats({ requester, ...(reach === undefined ? {} : { reach }), limit, now })
  }
  if (args.workflows !== undefined) {
    const { store } = args.workflows
    if (!store.queueStats) throw missing("workflow store", "queueStats")
    snapshot.workflows = await store.queueStats({ limit })
  }
  if (args.outbox !== undefined) {
    const { store } = args.outbox
    if (!store.listDue) throw missing("delivery store", "listDue")
    const bounded = Math.min(limit, MAX_DUE_DELIVERY_LIMIT)
    const due = await store.listDue({ limit: bounded, now })
    snapshot.outbox = summarizeQueue(due.map((record) => new Date(record.envelope.occurredAt)), bounded)
  }
  for (const [queue, stats] of Object.entries(snapshot)) {
    const labels = { [METRIC_LABELS.queue]: queue }
    recordMetric(args.metrics, METRIC_NAMES.queueDepth, stats.depth, labels)
    recordMetric(args.metrics, METRIC_NAMES.queueOldestAge, stats.oldestDueAt === null ? 0 : Math.max(0, now.getTime() - stats.oldestDueAt.getTime()) / 1000, labels)
  }
  return snapshot
}

function missing(store: string, method: string): ConfigurationError {
  return new ConfigurationError(`Queue metrics need a ${store} that implements ${method}. Fix: use a store that implements it, or leave that queue out.`)
}
