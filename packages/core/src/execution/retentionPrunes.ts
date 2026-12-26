import { ioArgs } from "../operation/deadline"
import { validateAuditPrune, type AssertionRetentionPort, type AuditRetentionPort } from "../events/durability/audit"
import { validateIdempotencyPrune, type IdempotencyRetentionPolicy, type IdempotencyRetentionPort } from "../events/durability/idempotency"
import { validateInboxPrune, validateOutboxPrune, validateOutboxTablePrune, type InboxRetentionPort, type OutboxRetentionPort, type OutboxTableRetentionPort } from "../events/durability/deliveryRetention"
import { validateWorkflowSignalPrune, type WorkflowSignalRetentionPort } from "../workflow/signalRetention"
import { validateWorkflowInstancePrune, type WorkflowInstanceRetentionPort } from "../workflow/instanceRetention"
import { validateTemporalPrune, type TemporalRetentionPort } from "../temporal/retention"
import { sequenceRetentionCutoff, validateSequencePrune, DEFAULT_SEQUENCE_PRUNE_LIMIT, type SequenceRetentionPort } from "../sequence/retention"
import type { SequenceDefinition } from "../sequence/types"
import { validateJobProgressPrune, validateJobPrune, type JobProgressRetentionPort, type JobRetentionPort } from "./jobRetention"
import type { PruneCount } from "../operation/pruneCount"
import type { RetentionPrune } from "./retentionRunner"

/** A prune's dry-run count, when the store can answer one: `undefined` otherwise, so the caller refuses instead of guessing. */
function counting(store: { readonly countPrunable?: unknown } | { readonly countPrunableInstances?: unknown }, call: (cap: number, io: ReturnType<typeof ioArgs>) => Promise<PruneCount>): Pick<RetentionPrune, "count"> {
  const answers = typeof (store as { countPrunable?: unknown }).countPrunable === "function" || typeof (store as { countPrunableInstances?: unknown }).countPrunableInstances === "function"
  return answers ? { count: (cap, io) => call(cap, ioArgs(io)) } : {}
}

/**
 * Ready-made retention prunes for the framework's retention ports. Each requires its window explicitly (there is no default
 * window), validates it with the port's own rules when built, and defaults `limit` to the port's default batch size. Pass
 * `name` to register one port twice with different windows.
 */
export interface RetentionPruneOptions { readonly limit?: number; readonly name?: string }

export function jobRetentionPrune(store: JobRetentionPort, options: RetentionPruneOptions & { readonly completedTtlMs: number }): RetentionPrune {
  const { limit } = validateJobPrune({ completedTtlMs: options.completedTtlMs, ...(options.limit === undefined ? {} : { limit: options.limit }) })
  return { name: options.name ?? "jobs", limit, run: (batch, io) => store.prune({ completedTtlMs: options.completedTtlMs, limit: batch }, ...ioArgs(io)), ...counting(store, (cap, io) => store.countPrunable!({ completedTtlMs: options.completedTtlMs, limit, cap }, ...io)) }
}

export function jobProgressRetentionPrune(store: JobProgressRetentionPort, options: RetentionPruneOptions = {}): RetentionPrune {
  const { limit } = validateJobProgressPrune(options.limit === undefined ? {} : { limit: options.limit })
  return { name: options.name ?? "job-progress", limit, run: (batch, io) => store.prune({ limit: batch }, ...ioArgs(io)), ...counting(store, (cap, io) => store.countPrunable!({ limit, cap }, ...io)) }
}

export function idempotencyRetentionPrune(store: IdempotencyRetentionPort, options: RetentionPruneOptions & { readonly retention: IdempotencyRetentionPolicy }): RetentionPrune {
  const { limit } = validateIdempotencyPrune({ retention: options.retention, ...(options.limit === undefined ? {} : { limit: options.limit }) })
  return { name: options.name ?? "idempotency", limit, run: (batch, io) => store.prune({ retention: options.retention, limit: batch }, ...ioArgs(io)) }
}

export function outboxRetentionPrune(store: OutboxRetentionPort, options: RetentionPruneOptions & { readonly publishedTtlMs: number }): RetentionPrune {
  const { limit } = validateOutboxPrune({ publishedTtlMs: options.publishedTtlMs, ...(options.limit === undefined ? {} : { limit: options.limit }) })
  return { name: options.name ?? "outbox", limit, run: (batch, io) => store.prune({ publishedTtlMs: options.publishedTtlMs, limit: batch }, ...ioArgs(io)), ...counting(store, (cap, io) => store.countPrunable!({ publishedTtlMs: options.publishedTtlMs, limit, cap }, ...io)) }
}

export function inboxRetentionPrune(store: InboxRetentionPort, options: RetentionPruneOptions & { readonly processedTtlMs: number }): RetentionPrune {
  const { limit } = validateInboxPrune({ processedTtlMs: options.processedTtlMs, ...(options.limit === undefined ? {} : { limit: options.limit }) })
  return { name: options.name ?? "inbox", limit, run: (batch, io) => store.prune({ processedTtlMs: options.processedTtlMs, limit: batch }, ...ioArgs(io)) }
}

/**
 * The outbox table prune examines at most `limit` old rows per batch and keeps undelivered ones, so a batch that deletes fewer
 * than `limit` ends the prune for this run; kept rows are reported as `undelivered`.
 */
export function outboxTableRetentionPrune(store: OutboxTableRetentionPort, options: RetentionPruneOptions & { readonly olderThanMs: number }): RetentionPrune {
  const { limit } = validateOutboxTablePrune({ olderThanMs: options.olderThanMs, ...(options.limit === undefined ? {} : { limit: options.limit }) })
  return { name: options.name ?? "outbox-table", limit, run: (batch, io) => store.prune({ olderThanMs: options.olderThanMs, limit: batch }, ...ioArgs(io)), ...counting(store, (cap, io) => store.countPrunable!({ olderThanMs: options.olderThanMs, limit, cap }, ...io)) }
}

export function auditRetentionPrune(store: AuditRetentionPort, options: RetentionPruneOptions & { readonly olderThanMs: number }): RetentionPrune {
  const { limit } = validateAuditPrune({ olderThanMs: options.olderThanMs, ...(options.limit === undefined ? {} : { limit: options.limit }) })
  return { name: options.name ?? "audit", limit, run: (batch, io) => store.prune({ olderThanMs: options.olderThanMs, limit: batch }, ...ioArgs(io)) }
}

/**
 * Deletes guard rows (D1 `idempotency_assertions`) older than `olderThanMs`, at most `limit` per batch. Guard rows are written by
 * the batch that commits them and nothing reads them afterwards, so a prune cannot change the outcome of a batch that is running.
 */
export function assertionRetentionPrune(store: AssertionRetentionPort, options: RetentionPruneOptions & { readonly olderThanMs: number }): RetentionPrune {
  const { limit } = validateAuditPrune({ olderThanMs: options.olderThanMs, ...(options.limit === undefined ? {} : { limit: options.limit }) })
  return { name: options.name ?? "assertions", limit, run: (batch, io) => store.prune({ olderThanMs: options.olderThanMs, limit: batch }, ...ioArgs(io)) }
}

/**
 * Deletes settled workflow signal receipts (closed because their instance ended, or consumed) older than `olderThanMs`; receipts
 * still pending for a live instance, and the receipt a live instance's current step resumed from, are kept.
 */
export function workflowSignalRetentionPrune(store: WorkflowSignalRetentionPort, options: RetentionPruneOptions & { readonly olderThanMs: number }): RetentionPrune {
  const { limit } = validateWorkflowSignalPrune({ olderThanMs: options.olderThanMs, ...(options.limit === undefined ? {} : { limit: options.limit }) })
  return { name: options.name ?? "workflow-signals", limit, run: (batch, io) => store.prune({ olderThanMs: options.olderThanMs, limit: batch }, ...ioArgs(io)), ...counting(store, (cap, io) => store.countPrunable!({ olderThanMs: options.olderThanMs, limit, cap }, ...io)) }
}

/**
 * Deletes finished workflow instances (and their signal receipts) older than `olderThanMs`, children before their parents; live
 * instances and the children a live parent still replays are kept. See `WorkflowInstancePruneRequest`.
 */
export function workflowInstanceRetentionPrune(store: WorkflowInstanceRetentionPort, options: RetentionPruneOptions & { readonly olderThanMs: number }): RetentionPrune {
  const { limit } = validateWorkflowInstancePrune({ olderThanMs: options.olderThanMs, ...(options.limit === undefined ? {} : { limit: options.limit }) })
  return { name: options.name ?? "workflow-instances", limit, run: (batch, io) => store.pruneInstances({ olderThanMs: options.olderThanMs, limit: batch }, ...ioArgs(io)), ...counting(store, (cap, io) => store.countPrunableInstances!({ olderThanMs: options.olderThanMs, limit, cap }, ...io)) }
}

/** Deletes temporal history below the newest snapshot older than `olderThanMs` of each resource. See `TemporalPruneRequest`. */
export function temporalRetentionPrune(store: TemporalRetentionPort, options: RetentionPruneOptions & { readonly olderThanMs: number }): RetentionPrune {
  const { limit } = validateTemporalPrune({ olderThanMs: options.olderThanMs, ...(options.limit === undefined ? {} : { limit: options.limit }) })
  return { name: options.name ?? "temporal-history", limit, run: (batch, io) => store.prune({ olderThanMs: options.olderThanMs, limit: batch }, ...ioArgs(io)), ...counting(store, (cap, io) => store.countPrunable!({ olderThanMs: options.olderThanMs, limit, cap }, ...io)) }
}

/**
 * Deletes the counter rows of the closed periods of one resetting sequence, keeping the current period and the `keepPeriods - 1` before it
 * (at least two). The cutoff is computed from `now` at each run; register one prune per sequence. See `sequenceRetentionCutoff`.
 */
export function sequenceRetentionPrune(store: SequenceRetentionPort, options: RetentionPruneOptions & { readonly definition: SequenceDefinition; readonly keepPeriods: number; readonly now?: () => Date }): RetentionPrune {
  const now = options.now ?? (() => new Date())
  const limit = options.limit ?? DEFAULT_SEQUENCE_PRUNE_LIMIT
  const cutoff = () => sequenceRetentionCutoff(options.definition, options.keepPeriods, now())
  return {
    name: options.name ?? `sequence:${options.definition.name}`,
    limit: validateSequencePrune({ name: options.definition.name, beforePeriod: "0000", limit }).limit,
    validate: () => { cutoff() },
    run: (batch, io) => store.prune({ name: options.definition.name, beforePeriod: cutoff(), limit: batch }, ...ioArgs(io)),
    ...counting(store, (cap, io) => store.countPrunable!({ name: options.definition.name, beforePeriod: cutoff(), limit, cap }, ...io)),
  }
}
