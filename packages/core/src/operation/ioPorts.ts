import type { CacheAdapter } from "../cache/cache"
import type { AuditRetentionPort, AuditSink } from "../events/durability/audit"
import type { AtomicBatchProvider } from "../persistence/provider"
import type { SemanticAtomicBatchProvider } from "../persistence/atomicBatchCommands"
import type { IdempotencyFinalizationPort, IdempotencyPort, IdempotencyRetentionPort, TransactionalIdempotencyPort } from "../events/durability/idempotency"
import type { InboxRetentionPort, OutboxRetentionPort, OutboxTableRetentionPort } from "../events/durability/deliveryRetention"
import type { InboxPort } from "../events/durability/inbox"
import type { LeasePort } from "../events/durability/lease"
import type { OutboxSink } from "../events/durability/outbox"
import type { EventPublisher, OutboxStore } from "../events/durability/outboxStore"
import type { OutboxAdminPort } from "../events/durability/outboxAdmin"
import type { JobProgressPort } from "../execution/jobProgress"
import type { JobProgressRetentionPort, JobRetentionPort } from "../execution/jobRetention"
import type { ScheduleQuarantineAdmin, ScheduleStore } from "../execution/scheduleStore"
import type { ScheduleWriteStore } from "../execution/scheduleCreate"
import type { JobStore } from "../execution/types"
import type { JobAdminPort } from "../execution/jobAdmin"
import type { VersionedBulkPersistence } from "../persistence/bulk"
import type { PessimisticLockingRepository, UnversionedRepository } from "../persistence/provider"
import type { AtomicRateLimitStore } from "../rate-limit/rateLimit"
import type { SourceLagPort } from "../persistence/readSource"
import type { SequenceStore } from "../sequence/types"
import type { TemporalHistoryStore } from "../temporal/types"
import type { WorkflowStore } from "../workflow/store"
import type { WorkflowChildStore } from "../workflow/childWorkflows"
import type { WorkflowSignalRetentionPort } from "../workflow/signalRetention"
import type { WorkflowInstanceRetentionPort } from "../workflow/instanceRetention"
import type { TemporalRetentionPort } from "../temporal/retention"
import type { SequenceRetentionPort } from "../sequence/retention"
import type { WorkflowAdminPort } from "../workflow/workflowAdmin"
import type { AdminJobBatchPlans, AdminOutboxBatchPlans, AdminWorkflowBatchPlans } from "../admin/config"
import type { IoSpec } from "./ioGuard"

/*
 * The I/O port inventory. Each constant names where every Promise-returning method of a port takes its `io`, and `guardIo`
 * (ioGuard.ts) enforces it. A method added to a port without an entry here fails to compile.
 *
 * Two conventions, chosen per port style and never mixed within a port:
 * - positional: an optional trailing `io` parameter. Used by every port whose methods take keys, records or scalars. The
 *   number is the index of `io` (`findById(id, io?)` is `1`; `update(id, data, options?, io?)` is `3`).
 * - args field: an optional `io` field of the single arguments object. Used only by the job store and the schedule store,
 *   whose every method takes one `XxxArgs` object (`{ field: 0 }`).
 */

/** Every repository method of `provider.repository(entity)`. */
export const REPOSITORY_IO: IoSpec<UnversionedRepository<unknown> & PessimisticLockingRepository<unknown> & VersionedBulkPersistence<unknown>> = Object.freeze({
  findById: 1,
  findOneWhere: 1,
  countUpTo: 2,
  findMany: 1,
  insert: 1,
  bulkInsert: 1,
  update: 3,
  updateOneWhere: 3,
  updateOneWhereReturning: 3,
  updateManyWhere: 3,
  delete: 2,
  deleteWhere: 2,
  findByIdForUpdate: 1,
  updateVersionedBatch: 2,
  deleteVersionedBatch: 2,
})

/** The atomic-batch execution methods of a provider: `executeAtomicBatch(plan, io?)` and `executeSemanticAtomicBatch(items, io?)`. */
export const ATOMIC_BATCH_IO: IoSpec<AtomicBatchProvider & SemanticAtomicBatchProvider> = Object.freeze({
  executeAtomicBatch: 1, executeSemanticAtomicBatch: 1,
})

export const CACHE_ADAPTER_IO: IoSpec<CacheAdapter> = Object.freeze({
  get: 1, set: 3, delete: 1, has: 1, clear: 0, addToTag: 2, getTagKeys: 1, deleteTag: 1, getTagGeneration: 1, advanceTagGeneration: 1,
})

export const RATE_LIMIT_STORE_IO: IoSpec<AtomicRateLimitStore> = Object.freeze({
  increment: 2, consume: 1, incrementAtomically: 2, consumeAtomically: 1,
})

export const IDEMPOTENCY_IO: IoSpec<IdempotencyPort & IdempotencyFinalizationPort & IdempotencyRetentionPort & TransactionalIdempotencyPort> = Object.freeze({
  acquire: 1, renew: 1, complete: 1, abandon: 1,
  claimPendingInvalidations: 1, ackClaimedInvalidation: 1, completeClaimedInvalidation: 1,
  prune: 1, markCommittedInTransaction: 2,
})

export const OUTBOX_SINK_IO: IoSpec<OutboxSink> = Object.freeze({ append: 1, appendMany: 1 })
export const AUDIT_SINK_IO: IoSpec<AuditSink> = Object.freeze({ write: 1 })
export const AUDIT_RETENTION_IO: IoSpec<AuditRetentionPort> = Object.freeze({ prune: 1 })

export const OUTBOX_STORE_IO: IoSpec<OutboxStore> = Object.freeze({ append: 1, get: 1, getMany: 1, claim: 4, markPublished: 2, recordFailure: 5, release: 2, listDue: 1 })
/** `publish(envelope, signal?, io?)`: the delivery runner's work signal is its own parameter. */
export const EVENT_PUBLISHER_IO: IoSpec<EventPublisher> = Object.freeze({ publish: 2 })
export const OUTBOX_RETENTION_IO: IoSpec<OutboxRetentionPort & InboxRetentionPort & OutboxTableRetentionPort> = Object.freeze({ prune: 1, countPrunable: 1 })

export const INBOX_IO: IoSpec<InboxPort> = Object.freeze({ observe: 1, get: 1, claim: 4, renew: 3, acknowledge: 3, scheduleRetry: 5, deadLetter: 3, release: 2, replay: 2, listDue: 1 })

export const LEASE_IO: IoSpec<LeasePort> = Object.freeze({ acquire: 3, renew: 3, release: 2, assertCurrent: 2 })

const ARGS = Object.freeze({ field: 0 })
export const JOB_STORE_IO: IoSpec<JobStore> = Object.freeze({
  enqueue: ARGS, getById: ARGS, getByCorrelationId: ARGS, getLatestPriorScheduleExecution: ARGS, getByIdempotencyKey: ARGS,
  claimDue: ARGS, start: ARGS, renewLease: ARGS, markSucceeded: ARGS, markRetrying: ARGS, markFailed: ARGS, release: ARGS,
  cancel: ARGS, findPending: ARGS, countWithoutAuthority: ARGS,
})
/** The operator ports: a job store's listing and requeue (args style, like the job store), a workflow store's listing and reopen, an outbox store's listing and requeue. */
export const JOB_ADMIN_IO: IoSpec<JobAdminPort> = Object.freeze({ list: ARGS, requeue: ARGS })
export const WORKFLOW_ADMIN_IO: IoSpec<WorkflowAdminPort> = Object.freeze({ list: 1, reopenCompensation: 2, migrateVersion: 2 })
export const OUTBOX_ADMIN_IO: IoSpec<OutboxAdminPort> = Object.freeze({ list: 1, requeue: 1 })
/** The atomic-batch planners of an operator tool's ports (`atomicBatchAdminPorts`): every call takes one arguments object. */
export const JOB_ADMIN_BATCH_IO: IoSpec<AdminJobBatchPlans> = Object.freeze({ requeue: ARGS, cancel: ARGS, prune: ARGS, countPrunable: ARGS })
export const WORKFLOW_ADMIN_BATCH_IO: IoSpec<AdminWorkflowBatchPlans> = Object.freeze({ reopenCompensation: ARGS, migrateVersion: ARGS })
export const OUTBOX_ADMIN_BATCH_IO: IoSpec<AdminOutboxBatchPlans> = Object.freeze({ requeue: ARGS, prune: ARGS, countPrunable: ARGS })
export const JOB_RETENTION_IO: IoSpec<JobRetentionPort & JobProgressRetentionPort> = Object.freeze({ prune: 1, countPrunable: 1 })
export const JOB_PROGRESS_IO: IoSpec<JobProgressPort> = Object.freeze({ read: 1, write: 3 })

export const SCHEDULE_STORE_IO: IoSpec<ScheduleStore & ScheduleQuarantineAdmin> = Object.freeze({
  claimDueSchedules: ARGS, advanceSchedule: ARGS, releaseSchedule: ARGS, renewScheduleLease: ARGS, clearScheduleQuarantine: 1,
})

/** The schedule store's write surface (`ScheduleWriteStore`): every call takes one arguments object. */
export const SCHEDULE_WRITE_STORE_IO: IoSpec<ScheduleWriteStore> = Object.freeze({ createSchedule: ARGS, getSchedule: ARGS, disableSchedule: ARGS })

export const WORKFLOW_STORE_IO: IoSpec<WorkflowStore> = Object.freeze({
  start: 1, get: 1, claimDue: 1, countWithoutAuthority: 0, assertLease: 1, renewLease: 2, commit: 2, deliverSignal: 2, cancel: 2, getSignal: 2, getSignalById: 2,
})
/** The child workflow store surface (docs/spec/workflow.md, "Child workflows"): the commit that starts children carries `io` at index 3. */
export const WORKFLOW_CHILD_STORE_IO: IoSpec<WorkflowChildStore> = Object.freeze({ commitWithChildren: 3, listUnsettledChildren: 1, markChildSettled: 1, listChildren: 2 })
export const WORKFLOW_SIGNAL_RETENTION_IO: IoSpec<WorkflowSignalRetentionPort> = Object.freeze({ prune: 1, countPrunable: 1 })
export const WORKFLOW_INSTANCE_RETENTION_IO: IoSpec<WorkflowInstanceRetentionPort> = Object.freeze({ pruneInstances: 1, countPrunableInstances: 1 })

export const SEQUENCE_STORE_IO: IoSpec<SequenceStore> = Object.freeze({ next: 3 })
export const TEMPORAL_HISTORY_IO: IoSpec<TemporalHistoryStore> = Object.freeze({ append: 1, saveSnapshot: 1, latestSnapshot: 2, revisions: 2 })
export const TEMPORAL_RETENTION_IO: IoSpec<TemporalRetentionPort> = Object.freeze({ prune: 1, countPrunable: 1 })
export const SEQUENCE_RETENTION_IO: IoSpec<SequenceRetentionPort> = Object.freeze({ prune: 1, countPrunable: 1 })

/** The replication-lag port a replica reports through: `readLag(io?)`. */
export const SOURCE_LAG_IO: IoSpec<SourceLagPort> = Object.freeze({ readLag: 0 })

/** Every port's `io` slots by name, for adapters and conformance suites that guard or test a port they hold. */
export const IO_PORT_SPECS = Object.freeze({
  repository: REPOSITORY_IO,
  atomicBatch: ATOMIC_BATCH_IO,
  cache: CACHE_ADAPTER_IO,
  rateLimitStore: RATE_LIMIT_STORE_IO,
  idempotency: IDEMPOTENCY_IO,
  outboxSink: OUTBOX_SINK_IO,
  auditSink: AUDIT_SINK_IO,
  auditRetention: AUDIT_RETENTION_IO,
  outboxStore: OUTBOX_STORE_IO,
  eventPublisher: EVENT_PUBLISHER_IO,
  deliveryRetention: OUTBOX_RETENTION_IO,
  inbox: INBOX_IO,
  lease: LEASE_IO,
  jobStore: JOB_STORE_IO,
  jobRetention: JOB_RETENTION_IO,
  jobAdmin: JOB_ADMIN_IO,
  workflowAdmin: WORKFLOW_ADMIN_IO,
  outboxAdmin: OUTBOX_ADMIN_IO,
  jobAdminBatch: JOB_ADMIN_BATCH_IO,
  workflowAdminBatch: WORKFLOW_ADMIN_BATCH_IO,
  outboxAdminBatch: OUTBOX_ADMIN_BATCH_IO,
  jobProgress: JOB_PROGRESS_IO,
  scheduleStore: SCHEDULE_STORE_IO,
  scheduleWriteStore: SCHEDULE_WRITE_STORE_IO,
  workflowStore: WORKFLOW_STORE_IO,
  workflowChildStore: WORKFLOW_CHILD_STORE_IO,
  workflowSignalRetention: WORKFLOW_SIGNAL_RETENTION_IO,
  workflowInstanceRetention: WORKFLOW_INSTANCE_RETENTION_IO,
  temporalRetention: TEMPORAL_RETENTION_IO,
  sequenceRetention: SEQUENCE_RETENTION_IO,
  sequenceStore: SEQUENCE_STORE_IO,
  temporalHistory: TEMPORAL_HISTORY_IO,
  sourceLag: SOURCE_LAG_IO,
})
