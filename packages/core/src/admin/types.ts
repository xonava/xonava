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
export interface JobsPruneAction extends AdminPruneBounds { readonly action: "jobs.prune"; readonly olderThanMs: number; readonly confirm?: boolean; readonly dryRun?: boolean }
export interface JobsPruneProgressAction extends AdminPruneBounds { readonly action: "jobs.prune-progress"; readonly confirm?: boolean; readonly dryRun?: boolean }

export interface WorkflowsListAction { readonly action: "workflows.list"; readonly status?: WorkflowStatus; readonly workflowType?: string; readonly workflowVersion?: number; readonly scope?: ExecutionScope; readonly limit?: number; readonly cursor?: string; readonly includeVariables?: boolean }
export interface WorkflowsGetAction { readonly action: "workflows.get"; readonly instanceId: string; readonly includeVariables?: boolean }
export interface WorkflowsRetryAction extends AdminConfirmation { readonly action: "workflows.retry"; readonly instanceId: string }
export interface WorkflowsCancelAction extends AdminConfirmation { readonly action: "workflows.cancel"; readonly instanceId: string }
/**
 * Moves one instance to a newer registered definition version through the registry's upcasters (docs/spec/workflow.md, "Definition
 * pinning"). The instance keeps running on its pinned version until this applies.
 */
export interface WorkflowsMigrateAction extends AdminConfirmation { readonly action: "workflows.migrate"; readonly instanceId: string; readonly toVersion: number }
export interface WorkflowsPruneSignalsAction extends AdminPruneBounds { readonly action: "workflows.prune-signals"; readonly olderThanMs: number; readonly confirm?: boolean; readonly dryRun?: boolean }

/**
 * Deletes finished workflow instances (and their signal receipts) older than a window, children before parents. `dryRun` validates the
 * window and the ports and reports the bounds without reading or deleting anything (no confirmation, no audit record).
 */
export interface WorkflowsPruneInstancesAction extends AdminPruneBounds { readonly action: "workflows.prune-instances"; readonly olderThanMs: number; readonly confirm?: boolean; readonly dryRun?: boolean }
/** Deletes temporal history that a snapshot older than the window makes unreachable. */
export interface TemporalPruneAction extends AdminPruneBounds { readonly action: "temporal.prune"; readonly olderThanMs: number; readonly confirm?: boolean; readonly dryRun?: boolean }
/** Deletes the counter rows of the closed periods of one resetting sequence, keeping the current period and the `keepPeriods - 1` before it. */
export interface SequencePruneAction extends AdminPruneBounds { readonly action: "sequence.prune"; readonly name: string; readonly keepPeriods: number; readonly confirm?: boolean; readonly dryRun?: boolean }

export interface OutboxListAction { readonly action: "outbox.list"; readonly state?: OutboxDeliveryState; readonly scopeId?: ExecutionScopeId; readonly limit?: number; readonly cursor?: string; readonly includePayload?: boolean }
export interface OutboxGetAction { readonly action: "outbox.get"; readonly messageId: string; readonly scopeId: ExecutionScopeId; readonly includePayload?: boolean }
export interface OutboxRetryAction extends AdminConfirmation { readonly action: "outbox.retry"; readonly messageId: string; readonly scopeId: ExecutionScopeId }
export interface OutboxPruneAction extends AdminPruneBounds { readonly action: "outbox.prune"; readonly publishedTtlMs: number; readonly confirm?: boolean; readonly dryRun?: boolean }
export interface OutboxPruneTableAction extends AdminPruneBounds { readonly action: "outbox.prune-table"; readonly olderThanMs: number; readonly confirm?: boolean; readonly dryRun?: boolean }

/** The domains a schema action is about; without it, the ones the migrator is configured with. */
export interface SchemaRequest { readonly domains?: readonly string[] }

/** Reports the framework's own schema migrations and which are applied. A read. */
export interface SchemaStatusAction extends SchemaRequest { readonly action: "schema.status" }
/**
 * Applies the framework's missing schema migrations in order. Framework migrations only, never the application's. It changes the
 * database schema, so it is a mutation (the authorizer must return a mutation plan) and needs `confirm: true`.
 */
export interface SchemaApplyAction extends AdminConfirmation, SchemaRequest { readonly action: "schema.apply" }

export type AdminAction =
  | SchemaStatusAction | SchemaApplyAction
  | JobsListAction | JobsGetAction | JobsRetryAction | JobsCancelAction | JobsPruneAction | JobsPruneProgressAction
  | WorkflowsListAction | WorkflowsGetAction | WorkflowsRetryAction | WorkflowsCancelAction | WorkflowsMigrateAction | WorkflowsPruneSignalsAction
  | WorkflowsPruneInstancesAction | TemporalPruneAction | SequencePruneAction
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
  readonly stoppedBy: "drained" | "batches" | "time" | "aborted" | "error" | "dry-run"
  readonly error?: string
  /** A dry run only: nothing was read or deleted. `window` is what the run would use (the cutoff period, or the age and the bounds). */
  readonly dryRun?: true
  /** A dry run only: how many rows the real prune would select now, counted by its own selection and capped (see `PRUNE_COUNT_CAP`); `wouldDeleteCapped` is true when there are that many or more. */
  readonly wouldDelete?: number
  readonly wouldDeleteCapped?: true
  readonly window?: Readonly<Record<string, string | number>>
}

/**
 * How the database stands against the migrations this build ships.
 * `current`: every shipped migration is recorded. `pending`: some are missing and none is recorded out of order. `uninitialised`: no
 * framework table exists yet (a fresh database). `unversioned`: framework tables exist but no schema version table records them, so
 * which migrations ran is unknown. `ahead`: the database records a migration this build does not ship (a newer framework schema).
 * `inconsistent`: a migration is recorded although an earlier one is not. `adoptable`: the complete schema of the last release before
 * domains; an apply records its domains. `outdated`: an older or changed schema of those releases. `conflict`: a table of a selected
 * domain exists although the domain is not recorded.
 */
export type SchemaState = "current" | "pending" | "uninitialised" | "unversioned" | "ahead" | "inconsistent" | "adoptable" | "outdated" | "conflict"

export interface SchemaMigrationView {
  readonly id: string
  readonly applied: boolean
}

export interface SchemaStatusView {
  readonly dialect: string
  readonly state: SchemaState
  /** Every domain this build ships, whether it is selected (or needed by a selected one) and whether the database holds it. */
  readonly domains: readonly { readonly name: string; readonly selected: boolean; readonly applied: boolean }[]
  /** The migrations of the selected domains, in order. */
  readonly migrations: readonly SchemaMigrationView[]
  /** The ids that are not recorded, in the order they would be applied. */
  readonly pending: readonly string[]
  /** Recorded ids this build does not ship (a newer schema than this CLI knows). */
  readonly unknown: readonly string[]
  /** The live columns compared with the shipped schema: names only, never values. Absent when the comparison cannot run (no tables yet). */
  readonly columns?: { readonly ok: boolean; readonly problem?: string }
  /** Whether `schema.apply` would run. `reason` says why it would not, or notes how it will run. */
  readonly canApply: boolean
  readonly reason?: string
}

/** What an apply did. `applied: false` carries a stable `reason` (`SCHEMA_AHEAD`, `SCHEMA_UNVERSIONED`, `SCHEMA_INCONSISTENT`, `SCHEMA_OUTDATED`, `SCHEMA_TABLES_EXIST`, `SCHEMA_LOCKED`, `MIGRATION_FAILED`). */
export interface SchemaApplyResult {
  readonly applied: boolean
  readonly reason?: string
  readonly state?: SchemaState
  /** The migrations this run applied, in order. */
  readonly migrations: readonly string[]
  /** The migrations still missing after the run (after a failure, the failed one and every later one). */
  readonly remaining: readonly string[]
  /** The domains recorded without running anything, because the database already held them (an adoption). */
  readonly adopted?: readonly string[]
  /** What a refusal found, and what to do. */
  readonly explanation?: string
  /** The migration that failed and why (the message names no value). The run stopped there. */
  readonly failed?: { readonly id: string; readonly message: string }
}

export type AdminResult = SchemaStatusView | SchemaApplyResult | AdminPage<JobView> | AdminPage<WorkflowView> | AdminPage<OutboxView> | JobView | WorkflowView | OutboxView | AdminChangeResult | AdminPruneResult
