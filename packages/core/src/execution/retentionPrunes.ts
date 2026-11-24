import {
  validateAuditPrune, validateIdempotencyPrune, validateInboxPrune, validateOutboxPrune, validateOutboxTablePrune,
  type AuditRetentionPort, type IdempotencyRetentionPolicy, type IdempotencyRetentionPort, type InboxRetentionPort,
  type OutboxRetentionPort, type OutboxTableRetentionPort,
} from "../events"
import { validateWorkflowSignalPrune, type WorkflowSignalRetentionPort } from "../workflow/signalRetention"
import { validateJobProgressPrune, validateJobPrune, type JobProgressRetentionPort, type JobRetentionPort } from "./jobRetention"
import type { RetentionPrune } from "./retentionRunner"

/**
 * Ready-made retention prunes for the framework's retention ports. Each requires its window explicitly (there is no default
 * window), validates it with the port's own rules when built, and defaults `limit` to the port's default batch size. Pass
 * `name` to register one port twice with different windows.
 */
export interface RetentionPruneOptions { readonly limit?: number; readonly name?: string }

export function jobRetentionPrune(store: JobRetentionPort, options: RetentionPruneOptions & { readonly completedTtlMs: number }): RetentionPrune {
  const { limit } = validateJobPrune({ completedTtlMs: options.completedTtlMs, ...(options.limit === undefined ? {} : { limit: options.limit }) })
  return { name: options.name ?? "jobs", limit, run: (batch) => store.prune({ completedTtlMs: options.completedTtlMs, limit: batch }) }
}

export function jobProgressRetentionPrune(store: JobProgressRetentionPort, options: RetentionPruneOptions = {}): RetentionPrune {
  const { limit } = validateJobProgressPrune(options.limit === undefined ? {} : { limit: options.limit })
  return { name: options.name ?? "job-progress", limit, run: (batch) => store.prune({ limit: batch }) }
}

export function idempotencyRetentionPrune(store: IdempotencyRetentionPort, options: RetentionPruneOptions & { readonly retention: IdempotencyRetentionPolicy }): RetentionPrune {
  const { limit } = validateIdempotencyPrune({ retention: options.retention, ...(options.limit === undefined ? {} : { limit: options.limit }) })
  return { name: options.name ?? "idempotency", limit, run: (batch) => store.prune({ retention: options.retention, limit: batch }) }
}

export function outboxRetentionPrune(store: OutboxRetentionPort, options: RetentionPruneOptions & { readonly publishedTtlMs: number }): RetentionPrune {
  const { limit } = validateOutboxPrune({ publishedTtlMs: options.publishedTtlMs, ...(options.limit === undefined ? {} : { limit: options.limit }) })
  return { name: options.name ?? "outbox", limit, run: (batch) => store.prune({ publishedTtlMs: options.publishedTtlMs, limit: batch }) }
}

export function inboxRetentionPrune(store: InboxRetentionPort, options: RetentionPruneOptions & { readonly processedTtlMs: number }): RetentionPrune {
  const { limit } = validateInboxPrune({ processedTtlMs: options.processedTtlMs, ...(options.limit === undefined ? {} : { limit: options.limit }) })
  return { name: options.name ?? "inbox", limit, run: (batch) => store.prune({ processedTtlMs: options.processedTtlMs, limit: batch }) }
}

/**
 * The outbox table prune examines at most `limit` old rows per batch and keeps undelivered ones, so a batch that deletes fewer
 * than `limit` ends the prune for this run; kept rows are reported as `undelivered`.
 */
export function outboxTableRetentionPrune(store: OutboxTableRetentionPort, options: RetentionPruneOptions & { readonly olderThanMs: number }): RetentionPrune {
  const { limit } = validateOutboxTablePrune({ olderThanMs: options.olderThanMs, ...(options.limit === undefined ? {} : { limit: options.limit }) })
  return { name: options.name ?? "outbox-table", limit, run: (batch) => store.prune({ olderThanMs: options.olderThanMs, limit: batch }) }
}

export function auditRetentionPrune(store: AuditRetentionPort, options: RetentionPruneOptions & { readonly olderThanMs: number }): RetentionPrune {
  const { limit } = validateAuditPrune({ olderThanMs: options.olderThanMs, ...(options.limit === undefined ? {} : { limit: options.limit }) })
  return { name: options.name ?? "audit", limit, run: (batch) => store.prune({ olderThanMs: options.olderThanMs, limit: batch }) }
}

/**
 * Deletes settled workflow signal receipts (closed because their instance ended, or consumed) older than `olderThanMs`; receipts
 * still pending for a live instance, and the receipt a live instance's current step resumed from, are kept.
 */
export function workflowSignalRetentionPrune(store: WorkflowSignalRetentionPort, options: RetentionPruneOptions & { readonly olderThanMs: number }): RetentionPrune {
  const { limit } = validateWorkflowSignalPrune({ olderThanMs: options.olderThanMs, ...(options.limit === undefined ? {} : { limit: options.limit }) })
  return { name: options.name ?? "workflow-signals", limit, run: (batch) => store.prune({ olderThanMs: options.olderThanMs, limit: batch }) }
}
