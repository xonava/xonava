import type { ExecutionScope, ExecutionScopeId } from "../domain/executionScope"
import type { JobStatus } from "../execution/types"
import type { WorkflowStatus } from "../workflow/types"
import type { OutboxDeliveryState } from "../events/durability/outboxStore"

/**
 * The job scope an operator administers. A tenant scope reads and changes that tenant's jobs; `platform` and `system` the jobs of
 * those scopes. Mirrors the job store's requester scopes: the store never shows one scope's jobs to another's requester.
 */
export type AdminJobScope =
  | { readonly kind: "tenant"; readonly tenantId: string }
  | { readonly kind: "platform" }
  | { readonly kind: "system" }

/** Settings every destructive action carries. `confirm` must be exactly `true`: a missing or falsy value is refused before anything runs. */
export interface AdminConfirmation { readonly confirm: boolean }
/** Settings of a prune: the batch size and how many batches one run may delete. */
export interface AdminPruneBounds { readonly limit?: number; readonly maxBatches?: number }

export interface JobsListAction { readonly action: "jobs.list"; readonly scope?: AdminJobScope; readonly status?: JobStatus; readonly jobType?: string; readonly limit?: number; readonly cursor?: string; readonly includePayload?: boolean }
export interface JobsGetAction { readonly action: "jobs.get"; readonly jobId: string; readonly scope?: AdminJobScope; readonly includePayload?: boolean }
export interface JobsRetryAction extends AdminConfirmation { readonly action: "jobs.retry"; readonly jobId: string; readonly scope?: AdminJobScope }
/** `force` is required to cancel a job a worker currently holds: the cancel fences the owner out, but work the owner already did is not undone. */
export interface JobsCancelAction extends AdminConfirmation { readonly action: "jobs.cancel"; readonly jobId: string; readonly scope?: AdminJobScope; readonly reason?: string; readonly force?: boolean }
export interface JobsPruneAction extends AdminConfirmation, AdminPruneBounds { readonly action: "jobs.prune"; readonly olderThanMs: number }
export interface JobsPruneProgressAction extends AdminConfirmation, AdminPruneBounds { readonly action: "jobs.prune-progress" }

export interface WorkflowsListAction { readonly action: "workflows.list"; readonly status?: WorkflowStatus; readonly workflowType?: string; readonly scope?: ExecutionScope; readonly limit?: number; readonly cursor?: string; readonly includeVariables?: boolean }
export interface WorkflowsGetAction { readonly action: "workflows.get"; readonly instanceId: string; readonly includeVariables?: boolean }
export interface WorkflowsRetryAction extends AdminConfirmation { readonly action: "workflows.retry"; readonly instanceId: string }
export interface WorkflowsCancelAction extends AdminConfirmation { readonly action: "workflows.cancel"; readonly instanceId: string }
/**
 * Moves one instance to a newer registered definition version through the registry's upcasters (docs/spec/workflow.md, "Definition
 * pinning"). The instance keeps running on its pinned version until this applies.
 */
export interface WorkflowsMigrateAction extends AdminConfirmation { readonly action: "workflows.migrate"; readonly instanceId: string; readonly toVersion: number }
export interface WorkflowsPruneSignalsAction extends AdminConfirmation, AdminPruneBounds { readonly action: "workflows.prune-signals"; readonly olderThanMs: number }

export interface OutboxListAction { readonly action: "outbox.list"; readonly state?: OutboxDeliveryState; readonly scopeId?: ExecutionScopeId; readonly limit?: number; readonly cursor?: string; readonly includePayload?: boolean }
export interface OutboxGetAction { readonly action: "outbox.get"; readonly messageId: string; readonly scopeId: ExecutionScopeId; readonly includePayload?: boolean }
export interface OutboxRetryAction extends AdminConfirmation { readonly action: "outbox.retry"; readonly messageId: string; readonly scopeId: ExecutionScopeId }
export interface OutboxPruneAction extends AdminConfirmation, AdminPruneBounds { readonly action: "outbox.prune"; readonly publishedTtlMs: number }
export interface OutboxPruneTableAction extends AdminConfirmation, AdminPruneBounds { readonly action: "outbox.prune-table"; readonly olderThanMs: number }

export type AdminAction =
  | JobsListAction | JobsGetAction | JobsRetryAction | JobsCancelAction | JobsPruneAction | JobsPruneProgressAction
  | WorkflowsListAction | WorkflowsGetAction | WorkflowsRetryAction | WorkflowsCancelAction | WorkflowsMigrateAction | WorkflowsPruneSignalsAction
  | OutboxListAction | OutboxGetAction | OutboxRetryAction | OutboxPruneAction | OutboxPruneTableAction

export type AdminActionName = AdminAction["action"]

/** A job as an operator sees it: durable data only. The claim token and the stored authority are never shown; payloads only on request. */
export interface JobView {
  readonly id: string
  readonly jobType: string
  readonly jobVersion: number
  readonly status: JobStatus
  readonly scope: string
  readonly tenantId: string | null
  readonly priority: number
  readonly attempts: number
  readonly maxAttempts: number | null
  readonly runAt: string
  readonly nextAttemptAt: string | null
  readonly leaseOwner: string | null
  readonly leaseExpiresAt: string | null
  readonly idempotencyKey: string | null
  readonly correlationId: string | null
  readonly partitionKey: string | null
  readonly lastError: string | null
  readonly hasAuthority: boolean
  readonly createdAt: string
  readonly startedAt: string | null
  readonly completedAt: string | null
  readonly payload?: string
  readonly resultPayload?: string | null
  readonly metadata?: Record<string, unknown> | null
}

export interface WorkflowView {
  readonly id: string
  readonly workflowType: string
  readonly workflowVersion: number
  readonly scope: ExecutionScope
  readonly status: WorkflowStatus
  readonly currentStep: string
  readonly stepAttempt: number
  readonly compensationStack: readonly string[]
  readonly waitingSignal: string | null
  readonly wakeAt: string | null
  readonly outcome: string | null
  readonly revision: number
  readonly failure: { readonly code: string; readonly message: string; readonly step: string; readonly phase: string; readonly attempt: number; readonly at: string } | null
  readonly leaseOwner: string | null
  readonly leaseExpiresAt: string | null
  readonly hasAuthority: boolean
  readonly createdAt: string
  readonly updatedAt: string
  /** The parent that started this instance as a child workflow, its key for that parent and its depth (0 for a root); null/0 for a root instance. */
  readonly parentId: string | null
  readonly childKey: string | null
  readonly depth: number
  /** `workflows.get` only, for a store with child workflows: this instance's children, by key. */
  readonly children?: readonly WorkflowChildView[]
  readonly variables?: Readonly<Record<string, unknown>>
}

export interface WorkflowChildView { readonly id: string; readonly key: string; readonly status: WorkflowStatus; readonly outcome: string | null }

export interface OutboxView {
  readonly messageId: string
  readonly scopeId: string
  readonly eventType: string
  readonly payloadVersion: number
  readonly occurredAt: string
  readonly idempotencyKey: string
  readonly state: OutboxDeliveryState
  readonly attempt: number
  readonly claimOwner: string | null
  readonly claimLeaseExpiresAt: string | null
  readonly nextAttemptAt: string | null
  readonly publishedAt: string | null
  readonly lastFailure: { readonly code: string; readonly occurredAt: string } | null
  readonly payload?: Readonly<Record<string, unknown>>
}

/** A page of views. A field-restricting authorization plan keeps the `rows` and `pageInfo` envelope and projects each row. */
export interface AdminPage<T> {
  readonly rows: readonly T[]
  readonly pageInfo: { readonly nextCursor: string | null; readonly limit: number }
}

/** The outcome of a state change. `applied: false` carries a stable `reason`; nothing changed. */
export interface AdminChangeResult {
  readonly applied: boolean
  readonly reason?: string
  /** The status the target had when the change was refused, so the operator sees why. */
  readonly status?: string
  /** `workflows.migrate` only: the definition version the instance was pinned to, and the one it is pinned to now. */
  readonly fromVersion?: number
  readonly toVersion?: number
}

/** What a prune run did, from the retention runner's report. */
export interface AdminPruneResult {
  readonly target: string
  readonly deleted: number
  readonly batches: number
  readonly undelivered?: number
  readonly moreRemaining: boolean
  readonly stoppedBy: "drained" | "batches" | "time" | "aborted" | "error"
  readonly error?: string
}

export type AdminResult = AdminPage<JobView> | AdminPage<WorkflowView> | AdminPage<OutboxView> | JobView | WorkflowView | OutboxView | AdminChangeResult | AdminPruneResult
