import type { IoContext } from "../operation/deadline"
import type { FencingToken } from "../domain/fencing"
import type { ExecutionScope } from "../domain/executionScope"
import type { WorkflowClaim, WorkflowInstance, WorkflowSignal } from "../workflow/types"
import { WorkflowDefinitionError } from "./workflowErrors"
import { executionScopesEqual } from "../domain/executionScope"
import { TenantScopeViolationError } from "../domain/errors"
import { assertIssuedDurableExecutionAuthority, encodeDurableExecutionAuthority, type DurableExecutionAuthorityV1 } from "../security/durableExecutionAuthority"

export interface StartWorkflowInput {
  readonly id: string
  readonly workflowType: string
  readonly workflowVersion: number
  readonly executionScope: ExecutionScope
  readonly initialStep: string
  readonly variables: Readonly<Record<string, unknown>>
  /**
   * The authority the instance runs under, captured from the starting operation (`MutationOperationContext.captureExecutionAuthority`).
   * Only an authority issued by core is accepted, for exactly this scope and `workflowVersion`. Omitting it stores none: the
   * instance then fails closed when a worker claims it.
   */
  readonly authority?: DurableExecutionAuthorityV1
  /** The trace every step of the instance continues. Stores default it to the trace of the operation that captured `authority`. */
  readonly traceContext?: import("../telemetry/tracing").TraceContext
}

/**
 * The start-time authority gate shared by every store: the authority must be core-issued (never caller data), for exactly the
 * instance's scope and definition version. Returns the canonical JSON to persist, or null when the instance carries none.
 */
export function encodeStartAuthority(input: Pick<StartWorkflowInput, "authority" | "executionScope" | "workflowVersion">): string | null {
  const authority = input.authority
  if (authority === undefined) return null
  assertIssuedDurableExecutionAuthority(authority, "Workflow authority")
  if (!executionScopesEqual(authority.scope, input.executionScope)) {
    throw new TenantScopeViolationError("Workflow refused: its authority was issued for a different execution scope than the instance, so it could run with the wrong privileges. Fix: start the workflow with authority issued from the same scope", { authorityScope: authority.scope.kind, workflowScope: input.executionScope.kind })
  }
  if (authority.definitionVersion !== input.workflowVersion) {
    throw new WorkflowDefinitionError(`Workflow authority was issued for definition version ${authority.definitionVersion}, but the instance is version ${input.workflowVersion}. Fix: start the instance with authority issued for the same definition version.`)
  }
  return encodeDurableExecutionAuthority(authority)
}
/**
 * Proof of a workflow claim: the instance, the revision the claim was taken at, and the `fence` (resource `workflow:<id>`) the
 * store returned in the `WorkflowClaim`. A store refuses a fence whose resource is not `instanceId`'s, whose token or owner is
 * not the live one, whose lease has expired, or whose revision is not the instance's current revision.
 */
export interface WorkflowFence { readonly instanceId: string; readonly revision: number; readonly fence: FencingToken }

/**
 * How a receipt id is deduplicated. `"instance"` (the default): the id is unique per workflow instance, so the same id on
 * another instance (or another tenant) is a separate receipt. `"global"` (explicit opt-in): the id is unique across every
 * instance and tenant of the store, and an id already stored for any instance is a duplicate.
 */
export type WorkflowSignalDedupe = "instance" | "global"
/** A signal to deliver: the receipt without its delivery time, plus the optional dedupe scope (default `"instance"`). */
export type WorkflowSignalDelivery = Omit<WorkflowSignal, "deliveredAt"> & { readonly dedupe?: WorkflowSignalDedupe }

/** The dedupe scope of a delivery: `undefined` means `"instance"`; anything but `"instance"` or `"global"` is a configuration error. */
export function resolveWorkflowSignalDedupe(value: unknown): WorkflowSignalDedupe {
  if (value === undefined || value === "instance") return "instance"
  if (value === "global") return "global"
  throw new WorkflowDefinitionError('Workflow signal dedupe must be "instance" or "global"')
}

/**
 * Signal receipt contract (normative text: docs/spec/workflow.md, "Signals").
 *
 * - A receipt is durable and is consumed AT MOST ONCE; it is pending until consumed.
 * - The store assigns each receipt a monotonic delivery order; "oldest pending" means smallest delivery order.
 * - Consumption happens in exactly two places, both atomic with the instance transition:
 *   1. `deliverSignal`, when the instance is waiting for that signal name (status `waiting`, no `wakeAt`);
 *   2. `commit`, when `isWorkflowSignalWait(next)` and a pending receipt with that name exists: the store consumes
 *      the oldest one and stores `resumeWorkflowFromBufferedSignal(next, receipt, now)` instead of `next`.
 *   Both record the consumed receipt id in `resumeSignalId`.
 */
export interface WorkflowStore {
  start(input: StartWorkflowInput, io?: IoContext): Promise<WorkflowInstance>
  get(instanceId: string, io?: IoContext): Promise<WorkflowInstance | null>
  /**
   * `requireAuthority`: claim only instances that carry a stored execution authority. The dispatcher always sets it, so
   * instances started before authority existed stay untouched (pending, waiting) until the operator backfills their authority
   * or restarts them, instead of being claimed and failed.
   */
  claimDue(args: { workerId: string; limit: number; leaseDurationMs: number; now?: Date; requireAuthority?: boolean }, io?: IoContext): Promise<readonly WorkflowClaim[]>
  /** Optional: how many non-terminal instances have no stored execution authority (what `requireAuthority` leaves unclaimed). A store may stop counting at a bound; read any positive value as "some are waiting". */
  countWithoutAuthority?(io?: IoContext): Promise<number>
  /**
   * Optional. The instances that wait for a worker, counted up to `limit`, and since when the longest waiting of them has.
   * Read by `collectQueueMetrics`; it claims nothing.
   */
  queueStats?(args: { limit: number }, io?: IoContext): Promise<import("../telemetry/queueMetrics").QueueStats>
  /** Proves that the claim is still current immediately before external activity execution. */
  assertLease(fence: WorkflowFence, io?: IoContext): Promise<boolean>
  /** Monotonically extends a current, unexpired claim. Returns false for a stale fence. */
  renewLease(fence: WorkflowFence, extendByMs: number, io?: IoContext): Promise<boolean>
  /**
   * Fenced transition. Besides persisting `next`, a store that buffers signals MUST, in the same atomic step, resume
   * a signal wait immediately when a pending receipt of the awaited name exists (see the interface comment).
   * Stores must persist `next.resumeSignalId` (null when absent).
   */
  commit(fence: WorkflowFence, next: WorkflowInstance, io?: IoContext): Promise<boolean>
  /**
   * Records a signal receipt. Idempotent by signal id within the instance (`{ delivered: false, duplicate: true }`; the same id on
   * another instance, or in another tenant, is a different receipt unless `dedupe: "global"` is requested); an unknown or
   * terminal instance yields `{ delivered: false, duplicate: false }` and stores nothing. Otherwise the receipt is
   * stored (pending) and, when the instance is waiting for that name, the oldest pending receipt of that name is
   * consumed and the instance made pending (`deliverWorkflowSignal`).
   */
  deliverSignal(signal: WorkflowSignalDelivery, now?: Date, io?: IoContext): Promise<{ delivered: boolean; duplicate: boolean }>
  cancel(instanceId: string, now?: Date, io?: IoContext): Promise<boolean>
  /**
   * Optional: the most recently delivered receipt with this name, whether pending or consumed. It is NOT
   * necessarily the receipt that resumed the step (a later signal of the same name may already be buffered), so the
   * dispatcher uses it only when the instance has no `resumeSignalId` or the store lacks `getSignalById`.
   */
  getSignal?(instanceId: string, name: string, io?: IoContext): Promise<WorkflowSignal | null>
  /**
   * Optional: the receipt with this id for this instance (pending or consumed), or null. The dispatcher hands the
   * receipt named by `instance.resumeSignalId` to the resumed step as `context.signal`.
   */
  getSignalById?(instanceId: string, signalId: string, io?: IoContext): Promise<WorkflowSignal | null>
}
