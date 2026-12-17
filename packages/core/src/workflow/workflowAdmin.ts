import { ConfigurationError } from "../domain/errors"
import { validateExecutionScope, type ExecutionScope } from "../domain/executionScope"
import { validateAdminPage, type AdminPageRequest } from "../domain/adminPaging"
import type { IoContext } from "../operation/deadline"
import type { WorkflowInstance, WorkflowStatus } from "./types"
import type { WorkflowMigrationPlan } from "./workflowMigration"

export const WORKFLOW_STATUSES: readonly WorkflowStatus[] = Object.freeze(["pending", "running", "waiting", "compensating", "succeeded", "failed", "cancelled", "compensation_failed"])

export interface ListWorkflowsArgs {
  readonly status?: WorkflowStatus
  readonly workflowType?: string
  /** Only instances at exactly this definition version (a positive integer). */
  readonly workflowVersion?: number
  /** Only instances of exactly this execution scope (kind and its tenant, platform, system or application key). */
  readonly scope?: ExecutionScope
  /** Page size; defaults to `DEFAULT_ADMIN_PAGE_LIMIT`, at most `MAX_ADMIN_PAGE_LIMIT`. */
  readonly limit?: number
  /** The `nextCursor` of the previous page. */
  readonly cursor?: string
}

/** Ascending instance id. `nextCursor` is null on the last page. */
export interface WorkflowPage {
  readonly instances: readonly WorkflowInstance[]
  readonly nextCursor: string | null
}

/**
 * What an operator tool needs from a workflow store beyond `WorkflowStore`.
 *
 * `reopenCompensation` retries the compensation of an instance in `compensation_failed`: the instance becomes `compensating`
 * again (`retryWorkflowCompensation`) with a fresh attempt budget and its remaining compensation stack, in one compare-and-set on
 * the status and the revision the store read. An instance in any other status, unknown, or changed since it was read is not
 * applied (`false`). A terminal instance holds no lease, so there is no worker to race; a worker claims the reopened instance
 * through the normal `claimDue`.
 */
export interface WorkflowAdminPort {
  list(args: ListWorkflowsArgs, io?: IoContext): Promise<WorkflowPage>
  reopenCompensation(instanceId: string, now?: Date, io?: IoContext): Promise<boolean>
  /**
   * Applies a core-issued migration plan (`planWorkflowMigration`; any other value is refused) in one compare-and-set: the instance is
   * moved to `plan.toVersion` with `plan.variables`, its revision advances and its lease is cleared, only while it still has the revision
   * and version the plan was read at, is `pending`, `running` or `waiting`, and holds no live lease. A worker that claimed, committed or
   * cancelled it meanwhile moved the revision, so the plan is not applied (`false`); a claim that races a migration either sees the
   * migrated row or has its commit refused by the revision. Optional: stores that cannot migrate omit it and `workflows.migrate` is refused.
   */
  migrateVersion?(plan: WorkflowMigrationPlan, now?: Date, io?: IoContext): Promise<boolean>
}

/** How a store matches an execution scope: the scope kind and the one identifying field the kind carries. */
export interface WorkflowScopeMatch {
  readonly kind: ExecutionScope["kind"]
  readonly field: "tenantId" | "platformKey" | "systemKey" | "applicationKey"
  readonly value: string
}

export function workflowScopeMatch(scope: ExecutionScope): WorkflowScopeMatch {
  switch (scope.kind) {
    case "tenant": return { kind: "tenant", field: "tenantId", value: scope.tenantId }
    case "platform": return { kind: "platform", field: "platformKey", value: scope.platformKey }
    case "system": return { kind: "system", field: "systemKey", value: scope.systemKey }
    case "application": return { kind: "application", field: "applicationKey", value: scope.applicationKey }
  }
}

export interface ValidatedWorkflowList extends AdminPageRequest {
  readonly status?: WorkflowStatus
  readonly workflowType?: string
  readonly workflowVersion?: number
  readonly scope?: WorkflowScopeMatch
}

export function validateWorkflowList(args: ListWorkflowsArgs): ValidatedWorkflowList {
  const page = validateAdminPage(args)
  if (args.status !== undefined && !WORKFLOW_STATUSES.includes(args.status)) throw new ConfigurationError(`Workflow status must be one of ${WORKFLOW_STATUSES.join(", ")}`)
  if (args.workflowType !== undefined && (typeof args.workflowType !== "string" || args.workflowType.length === 0)) throw new ConfigurationError("Workflow type filter must be a non-empty string")
  if (args.workflowVersion !== undefined && (typeof args.workflowVersion !== "number" || !Number.isSafeInteger(args.workflowVersion) || args.workflowVersion < 1)) throw new ConfigurationError("Workflow version filter must be a positive integer. Fix: pass the definition version number, for example 2")
  let scope: WorkflowScopeMatch | undefined
  if (args.scope !== undefined) {
    try { scope = workflowScopeMatch(validateExecutionScope(args.scope)) } catch (error) { throw new ConfigurationError("Workflow scope filter is not a valid execution scope. Fix: pass { kind: \"tenant\", tenantId } or { kind: \"platform\" }", { cause: error }) }
  }
  return Object.freeze({ ...page, ...(args.status === undefined ? {} : { status: args.status }), ...(args.workflowType === undefined ? {} : { workflowType: args.workflowType }), ...(args.workflowVersion === undefined ? {} : { workflowVersion: args.workflowVersion }), ...(scope === undefined ? {} : { scope }) })
}
