import type { IoContext } from "../operation/deadline"
import type { ExecutionScope } from "../domain/executionScope"
import { executionScopesEqual } from "../domain/executionScope"
import { FrameworkCoreError } from "../domain/errors"
import { cloneAndFreezeDefinition } from "../kernel/definitionIntegrity"
import { deriveDurableExecutionAuthority, type DurableExecutionAuthorityV1 } from "../security/durableExecutionAuthority"
import type { WorkflowFence, WorkflowSignalDelivery, WorkflowStore } from "./store"
import type { WorkflowChildOutcome, WorkflowChildResult, WorkflowChildStart, WorkflowDefinition, WorkflowInstance, WorkflowSignal } from "./types"
import { assertWorkflowDurableValue } from "./workflowDefinition"
import { WorkflowDefinitionError, WorkflowStateError } from "./workflowErrors"

/**
 * Child workflows (normative text: docs/spec/workflow.md, "Child workflows").
 *
 * A step returns `children` with a `next`, `wait` or `sleep` result. Core turns each request into a `WorkflowChildStartPlan`
 * (the child's scope, authority, parent link and id come only from the parent's stored state) and hands the plans to
 * `WorkflowChildStore.commitWithChildren`, which inserts the children in the SAME transaction as the parent's transition, under the
 * parent's fence. When a child ends, `settleWorkflowChildren` delivers a core-issued result signal to the parent through the ordinary
 * `deliverSignal`, so the parent is resumed by the existing signal machinery.
 */

/** Prefix of every child instance id. `start()` refuses ids that begin with it, so a child id can only come from a parent's commit. */
export const WORKFLOW_CHILD_ID_PREFIX = "wfchild:"
/** Prefix of the reserved signal names a child result is delivered under. Only core-issued deliveries may use it. */
export const WORKFLOW_CHILD_SIGNAL_PREFIX = "workflow.child."
export const MAX_WORKFLOW_CHILD_KEY_LENGTH = 64
/** The narrowest id column of a framework store (MySQL `VARCHAR(100)`, byte exact): a child id, which is also its result receipt id, must fit. */
export const MAX_WORKFLOW_CHILD_ID_BYTES = 100
/** Children one step may start at once. */
export const MAX_WORKFLOW_CHILDREN_PER_STEP = 32

export const DEFAULT_MAX_WORKFLOW_CHILD_DEPTH = 4
export const MAX_WORKFLOW_CHILD_DEPTH = 16
export const DEFAULT_MAX_WORKFLOW_CHILDREN_PER_PARENT = 32
export const MAX_WORKFLOW_CHILDREN_PER_PARENT = 1000
export const DEFAULT_MAX_WORKFLOW_CHILD_TREE_SIZE = 256
export const MAX_WORKFLOW_CHILD_TREE_SIZE = 10000

/** The limits a store enforces atomically when it inserts children. Always both set: there is no unlimited mode. */
export interface WorkflowChildLimits {
  /** Deepest instance a child may be: roots are depth 0, so `maxDepth: 1` allows children but no grandchildren. */
  readonly maxDepth: number
  /** Children (live or ended) one parent may ever have. */
  readonly maxChildrenPerParent: number
  /** Descendants (live or ended, at every depth) one root instance may ever have: bounds the whole tree, which the two limits above only bound per level. */
  readonly maxTreeSize: number
}

/** The opt-in for child workflows on the dispatcher. Without it a step that returns `children` fails closed. */
export interface WorkflowChildOptions {
  /** How deep children may start children of their own. */
  readonly maxDepth?: number
  /** Children one parent may have over its whole life. */
  readonly maxChildrenPerParent?: number
  /** Workflows below one root, all levels together. */
  readonly maxTreeSize?: number
  /** Ended children settled per dispatch tick (1 to 1000, default 50). */
  readonly settleLimit?: number
  /** Parents settled at once within a tick (1 to 64, default 1). One parent's children are always settled in order. */
  readonly settleConcurrency?: number
}

export function resolveWorkflowChildLimits(options: WorkflowChildOptions | undefined): WorkflowChildLimits {
  if (options === undefined || options === null || typeof options !== "object") throw new WorkflowDefinitionError("Workflow childWorkflows must be an object")
  const maxDepth = options.maxDepth ?? DEFAULT_MAX_WORKFLOW_CHILD_DEPTH
  const maxChildrenPerParent = options.maxChildrenPerParent ?? DEFAULT_MAX_WORKFLOW_CHILDREN_PER_PARENT
  if (!Number.isSafeInteger(maxDepth) || maxDepth < 1 || maxDepth > MAX_WORKFLOW_CHILD_DEPTH) throw new WorkflowDefinitionError(`Workflow childWorkflows.maxDepth must be an integer from 1 to ${MAX_WORKFLOW_CHILD_DEPTH}`)
  if (!Number.isSafeInteger(maxChildrenPerParent) || maxChildrenPerParent < 1 || maxChildrenPerParent > MAX_WORKFLOW_CHILDREN_PER_PARENT) throw new WorkflowDefinitionError(`Workflow childWorkflows.maxChildrenPerParent must be an integer from 1 to ${MAX_WORKFLOW_CHILDREN_PER_PARENT}`)
  const maxTreeSize = options.maxTreeSize ?? DEFAULT_MAX_WORKFLOW_CHILD_TREE_SIZE
  if (!Number.isSafeInteger(maxTreeSize) || maxTreeSize < 1 || maxTreeSize > MAX_WORKFLOW_CHILD_TREE_SIZE) throw new WorkflowDefinitionError(`Workflow childWorkflows.maxTreeSize must be an integer from 1 to ${MAX_WORKFLOW_CHILD_TREE_SIZE}`)
  return Object.freeze({ maxDepth, maxChildrenPerParent, maxTreeSize })
}

export const MAX_WORKFLOW_CHILD_SETTLE_CONCURRENCY = 64

/** The settle batch size and parallelism the dispatcher passes to `settleWorkflowChildren`; fails closed on a bad value. */
export function resolveWorkflowChildSettle(options: WorkflowChildOptions): { readonly limit: number; readonly concurrency: number } {
  const limit = options.settleLimit ?? DEFAULT_WORKFLOW_CHILD_SETTLE_LIMIT
  const concurrency = options.settleConcurrency ?? 1
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 1000) throw new WorkflowDefinitionError("Workflow childWorkflows.settleLimit must be an integer from 1 to 1000. Fix: set settleLimit inside that range.")
  if (!Number.isSafeInteger(concurrency) || concurrency < 1 || concurrency > MAX_WORKFLOW_CHILD_SETTLE_CONCURRENCY) throw new WorkflowDefinitionError(`Workflow childWorkflows.settleConcurrency must be an integer from 1 to ${MAX_WORKFLOW_CHILD_SETTLE_CONCURRENCY}. Fix: set settleConcurrency inside that range.`)
  return Object.freeze({ limit, concurrency })
}

/** A child could not be started (depth or fan-out limit, duplicate key, wrong parent). The step fails closed with `code`. */
export class WorkflowChildError extends FrameworkCoreError {
  constructor(message: string, readonly childCode: WorkflowChildErrorCode, details?: unknown) { super(message, "CONFLICT", details) }
}
export type WorkflowChildErrorCode =
  | "CHILD_DEPTH_EXCEEDED" | "CHILD_LIMIT_EXCEEDED" | "CHILD_KEY_DUPLICATE" | "CHILD_PARENT_MISMATCH" | "CHILD_PLAN_INVALID"
  | "CHILD_TREE_LIMIT_EXCEEDED" | "CHILD_LIVE_AT_COMPLETION"

export function workflowChildId(parentId: string, key: string): string { return `${WORKFLOW_CHILD_ID_PREFIX}${parentId}:${key}` }
export function workflowChildSignalName(key: string): string { return `${WORKFLOW_CHILD_SIGNAL_PREFIX}${key}` }
export function isWorkflowChildSignalName(name: string): boolean { return name.startsWith(WORKFLOW_CHILD_SIGNAL_PREFIX) }
/** The key a child result signal name carries, or null for any other name. */
export function workflowChildKeyOfSignalName(name: string): string | null {
  if (!isWorkflowChildSignalName(name)) return null
  const key = name.slice(WORKFLOW_CHILD_SIGNAL_PREFIX.length)
  return CHILD_KEY.test(key) ? key : null
}

const CHILD_KEY = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/
const CHILD_START_KEYS: readonly string[] = ["key", "workflowType", "workflowVersion", "variables"]
const byteLength = (value: string): number => new TextEncoder().encode(value).byteLength

/** A top-level instance may not take an id in the child namespace: a child id is only ever minted by a parent's commit. */
export function assertStartableWorkflowId(id: string): void {
  if (typeof id === "string" && id.startsWith(WORKFLOW_CHILD_ID_PREFIX)) throw new WorkflowDefinitionError(`Workflow id refused: ids beginning with "${WORKFLOW_CHILD_ID_PREFIX}" are reserved for child workflows. Fix: choose an id that does not start with "${WORKFLOW_CHILD_ID_PREFIX}".`)
}

/**
 * The shape check of a `children` list on a step result (a malformed result fails the step with INVALID_STEP_RESULT). Exact keys:
 * a child that names an authority, scope, parent or id is refused, never ignored, so a step cannot believe it chose them.
 */
export function assertWellFormedChildStarts(children: unknown, resultKind: string): asserts children is readonly WorkflowChildStart[] {
  const invalid = (reason: string): never => { throw new WorkflowStateError(`Workflow step returned malformed children: ${reason}`) }
  if (resultKind !== "next" && resultKind !== "wait" && resultKind !== "sleep") invalid(`a ${resultKind} result cannot start children`)
  if (!Array.isArray(children)) return invalid("children must be an array")
  if (children.length === 0 || children.length > MAX_WORKFLOW_CHILDREN_PER_STEP) invalid(`a step starts 1 to ${MAX_WORKFLOW_CHILDREN_PER_STEP} children`)
  const keys = new Set<string>()
  for (const child of children as unknown[]) {
    if (!child || typeof child !== "object" || Array.isArray(child)) return invalid("each child must be an object")
    const record = child as Record<string, unknown>
    for (const name of Object.keys(record)) if (!CHILD_START_KEYS.includes(name)) invalid(`a child names "${name}"; only ${CHILD_START_KEYS.join(", ")} are allowed (scope, authority and parent are decided by core)`)
    if (typeof record.key !== "string" || !CHILD_KEY.test(record.key)) invalid(`child key must match ${CHILD_KEY.source}`)
    if (keys.has(record.key as string)) invalid(`child key "${String(record.key)}" appears twice`)
    keys.add(record.key as string)
    if (typeof record.workflowType !== "string" || record.workflowType.length === 0) invalid("child workflowType must be a non-empty string")
    if (!Number.isSafeInteger(record.workflowVersion) || (record.workflowVersion as number) < 1) invalid("child workflowVersion must be a positive integer")
    if (!record.variables || typeof record.variables !== "object" || Array.isArray(record.variables)) invalid("child variables must be an object")
  }
}

/**
 * A child ready to insert: everything decided by core. It is issued only by `planWorkflowChildren`; a store accepts nothing else
 * (`assertIssuedWorkflowChildPlan`), so a spread copy, a JSON round trip or a cast is refused.
 */
export interface WorkflowChildStartPlan {
  readonly parentId: string
  readonly key: string
  readonly childId: string
  readonly workflowType: string
  readonly workflowVersion: number
  readonly initialStep: string
  readonly executionScope: ExecutionScope
  readonly variables: Readonly<Record<string, unknown>>
  readonly authority: DurableExecutionAuthorityV1
  readonly limits: WorkflowChildLimits
  /** The starting step's trace context, so the child's steps are children of that step. */
  readonly traceContext?: import("../telemetry/tracing").TraceContext
}

const issuedChildPlans = new WeakSet<object>()
export function isIssuedWorkflowChildPlan(value: unknown): value is WorkflowChildStartPlan { return typeof value === "object" && value !== null && issuedChildPlans.has(value) }
export function assertIssuedWorkflowChildPlan(value: unknown): asserts value is WorkflowChildStartPlan {
  if (!isIssuedWorkflowChildPlan(value)) throw new WorkflowChildError("A child workflow plan must be issued by core (planWorkflowChildren)", "CHILD_PLAN_INVALID")
}

/**
 * Plans the children a running parent step asked for. The parent is the instance the dispatcher claimed and `parentAuthority` the
 * authority core resolved from that instance's stored column (never anything the step returned). Each child:
 * - runs in the parent's execution scope (tenant, platform, system or application scope is inherited, not chosen);
 * - runs under `deriveDurableExecutionAuthority(parent)`: the same identity, scope, provenance, basis and revalidation, so it is never
 *   wider than the parent's (the derive step also refuses to relax an exact definition version rule or drop a revalidation);
 * - has the deterministic id `wfchild:<parentId>:<key>`, so one parent key is one child however often the step is retried.
 * Definition and variable problems are `WorkflowStateError`s: the step failed, not the store.
 */
export function planWorkflowChildren(args: {
  readonly parent: Pick<WorkflowInstance, "id" | "executionScope">
  readonly parentAuthority: DurableExecutionAuthorityV1
  readonly children: readonly WorkflowChildStart[]
  readonly limits: WorkflowChildLimits
  readonly definition: (type: string, version: number) => WorkflowDefinition | undefined
  readonly now: Date
  readonly traceContext?: import("../telemetry/tracing").TraceContext
}): readonly WorkflowChildStartPlan[] {
  return Object.freeze(args.children.map((child) => {
    const definition = args.definition(child.workflowType, child.workflowVersion)
    if (!definition) throw new WorkflowStateError(`Child workflow is not registered: ${child.workflowType}@${child.workflowVersion}`)
    const childId = workflowChildId(args.parent.id, child.key)
    if (byteLength(childId) > MAX_WORKFLOW_CHILD_ID_BYTES) throw new WorkflowStateError(`Child workflow id exceeds ${MAX_WORKFLOW_CHILD_ID_BYTES} bytes; use a shorter key or parent id`)
    let variables: Readonly<Record<string, unknown>>
    try {
      variables = definition.decodeVariables(child.variables)
      assertWorkflowDurableValue(variables, "Child workflow variables")
    } catch (error) {
      throw new WorkflowStateError(`Child workflow variables are invalid: ${error instanceof Error ? error.message : "decode failed"}`)
    }
    const authority = deriveDurableExecutionAuthority(args.parentAuthority, { causation: { kind: "workflow", workflowId: args.parent.id }, definitionVersion: definition.version, now: args.now })
    const plan: WorkflowChildStartPlan = Object.freeze({
      parentId: args.parent.id, key: child.key, childId, workflowType: definition.type, workflowVersion: definition.version, initialStep: definition.initialStep,
      executionScope: cloneAndFreezeDefinition(args.parent.executionScope, true), variables: cloneAndFreezeDefinition(variables, true), authority, limits: args.limits,
      ...(args.traceContext !== undefined ? { traceContext: args.traceContext } : {}),
    })
    issuedChildPlans.add(plan)
    return plan
  }))
}

/**
 * The one check every store runs, inside the parent's locked, fenced transaction, before it inserts a plan: the plan is core's, it
 * is for the instance being committed, and the child lands inside the limits given the parent's stored depth and child count.
 */
export function assertWorkflowChildPlanAdmissible(plan: unknown, state: { readonly parentId: string; readonly parentDepth: number; readonly existingChildren: number; readonly planned: number; readonly treeDescendants: number }): asserts plan is WorkflowChildStartPlan {
  assertIssuedWorkflowChildPlan(plan)
  if (plan.parentId !== state.parentId) throw new WorkflowChildError("A child workflow plan names a different parent than the instance being committed, so children could attach to the wrong workflow. Fix: build the plan from the instance that is committing", "CHILD_PARENT_MISMATCH")
  if (state.parentDepth + 1 > plan.limits.maxDepth) throw new WorkflowChildError(`Child workflow refused: depth ${state.parentDepth + 1} exceeds the limit of ${plan.limits.maxDepth}. Fix: flatten the workflow tree, or raise the child limit maxDepth.`, "CHILD_DEPTH_EXCEEDED")
  if (state.existingChildren + state.planned > plan.limits.maxChildrenPerParent) throw new WorkflowChildError(`Workflow ${state.parentId} would have ${state.existingChildren + state.planned} children, but the limit is ${plan.limits.maxChildrenPerParent}. Fix: start fewer children from one parent, or raise maxChildrenPerParent.`, "CHILD_LIMIT_EXCEEDED")
  if (state.treeDescendants + state.planned > plan.limits.maxTreeSize) throw new WorkflowChildError(`Workflow ${state.parentId} would grow its tree to ${state.treeDescendants + state.planned} descendants, but the limit is ${plan.limits.maxTreeSize}. Fix: start fewer descendants, or raise maxTreeSize.`, "CHILD_TREE_LIMIT_EXCEEDED")
}

/**
 * A parent whose commit would move it to `succeeded` while a child is not terminal fails closed: it would leave work running that nothing waits
 * for. Stores check this under the parent's row lock, in the commit's own transaction (D1: in its batch).
 */
export function assertNoLiveChildrenAtCompletion(parentId: string, liveChildren: number): void {
  if (liveChildren > 0) throw new WorkflowChildError(`Workflow ${parentId} cannot complete while ${liveChildren} of its children have not ended, because that would leave work nothing waits for. Fix: wait for the children (a child result signal) before completing the parent.`, "CHILD_LIVE_AT_COMPLETION")
}

/**
 * What a store adds to `WorkflowStore` to support child workflows. Every method is a thin, atomic operation: the rules (ids, authority,
 * limits, result building) live in core.
 */
export interface WorkflowChildStore {
  /** Declares the capability. A dispatcher refuses `children` from a store without it. */
  readonly supportsChildWorkflows: true
  /**
   * `WorkflowStore.commit`, plus: in the SAME transaction (D1: the same batch), after the fence is verified and only if the parent's
   * row is changed by this commit, insert each plan as a `pending` instance whose parent is the committed instance (`parent_id`, `child_key`,
   * `depth = parent depth + 1`, authority from the plan, awaiting settlement). The store checks each plan with
   * `assertWorkflowChildPlanAdmissible` against the parent's stored depth and its existing child count and its tree's descendant count (read under the root's and the parent's row locks)
   * and throws `WorkflowChildError` WITHOUT committing anything when one fails. A stale or refused fence returns false and starts nothing.
   * A key that already exists for this parent is `CHILD_KEY_DUPLICATE`. The root instance of the tree is locked before the parent when children are inserted, so the tree-wide count (`maxTreeSize`) is atomic. ANY commit (with or without children) that moves the instance to `succeeded` while one of its children is not terminal throws `WorkflowChildError` `CHILD_LIVE_AT_COMPLETION` and commits nothing (`assertNoLiveChildrenAtCompletion`). `commit(fence, next)` is `commitWithChildren(fence, next, [])`.
   */
  commitWithChildren(fence: WorkflowFence, next: WorkflowInstance, children: readonly WorkflowChildStartPlan[], io?: IoContext): Promise<boolean>
  /** Ended children whose result has not been delivered to their parent yet, oldest first. */
  listUnsettledChildren(limit: number, io?: IoContext): Promise<readonly WorkflowInstance[]>
  /** Records that the child's result reached its parent (or that the parent no longer needs it). Idempotent; only for an ended child. */
  markChildSettled(childId: string, io?: IoContext): Promise<void>
  /** The children of a parent by child key, for operators. */
  listChildren(parentId: string, limit: number, io?: IoContext): Promise<readonly WorkflowInstance[]>
}

/** Whether an operator port (a view of a store) can list children. */
export function canListWorkflowChildren<T extends object>(store: T): store is T & Pick<WorkflowChildStore, "listChildren"> {
  const candidate = store as Partial<WorkflowChildStore>
  return candidate.supportsChildWorkflows === true && typeof candidate.listChildren === "function"
}

export function supportsWorkflowChildren<T extends WorkflowStore>(store: T): store is T & WorkflowChildStore {
  const candidate = store as Partial<WorkflowChildStore>
  return candidate.supportsChildWorkflows === true && typeof candidate.commitWithChildren === "function" && typeof candidate.listUnsettledChildren === "function" &&
    typeof candidate.markChildSettled === "function" && typeof candidate.listChildren === "function" && typeof (store as Partial<WorkflowStore>).getSignalById === "function"
}

// Reserved signal names and ids are core's: a delivery that uses them must have been issued below.
const issuedDeliveries = new WeakSet<object>()

/** A store refuses a delivery whose name or id is in the child namespace unless core issued it (`issueChildResultDelivery`). */
export function assertWorkflowSignalDeliverable(signal: Pick<WorkflowSignalDelivery, "id" | "name">): void {
  const reserved = (typeof signal.name === "string" && isWorkflowChildSignalName(signal.name)) || (typeof signal.id === "string" && signal.id.startsWith(WORKFLOW_CHILD_ID_PREFIX))
  if (reserved && !issuedDeliveries.has(signal)) throw new WorkflowStateError("Workflow signal names and ids in the child workflow namespace are reserved for core")
}

export function childOutcome(child: Pick<WorkflowInstance, "status" | "outcome">): WorkflowChildOutcome | null {
  if (child.status !== "succeeded" && child.status !== "failed" && child.status !== "cancelled" && child.status !== "compensation_failed") return null
  return child.outcome === "succeeded" || child.outcome === "failed" || child.outcome === "cancelled" ? child.outcome : null
}

function issueChildResultDelivery(parentId: string, child: WorkflowInstance, key: string, outcome: WorkflowChildOutcome): WorkflowSignalDelivery {
  // The payload only announces; the parent's step reads the child's own row (see `buildWorkflowChildResult`).
  const delivery: WorkflowSignalDelivery = Object.freeze({ id: child.id, instanceId: parentId, name: workflowChildSignalName(key), payload: Object.freeze({ childId: child.id, key, outcome }) })
  issuedDeliveries.add(delivery)
  return delivery
}

export interface SettleWorkflowChildrenResult {
  /** Results delivered or found already delivered, and now marked settled. */
  readonly settled: number
  /** Ended children whose row did not describe a valid link to a parent; left untouched (and reported) rather than guessed at. */
  readonly skipped: number
}

export const DEFAULT_WORKFLOW_CHILD_SETTLE_LIMIT = 50

/**
 * Delivers the result of every ended child to its parent as a core-issued signal through the store's own `deliverSignal`, then marks
 * the child settled. Safe to repeat and to run concurrently and across crashes: the receipt id is the child id, so a second delivery
 * is a duplicate (no second wake), and a crash between the delivery and the mark just repeats both. A parent that no longer takes
 * signals (ended, or gone) stores nothing, and the child is marked settled all the same.
 */
export async function settleWorkflowChildren(store: WorkflowStore & WorkflowChildStore, args: { readonly limit?: number; readonly concurrency?: number; readonly now?: Date } = {}, io?: IoContext): Promise<SettleWorkflowChildrenResult> {
  const limit = args.limit ?? DEFAULT_WORKFLOW_CHILD_SETTLE_LIMIT
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 1000) throw new WorkflowDefinitionError("Workflow child settle limit must be an integer from 1 to 1000")
  const concurrency = args.concurrency ?? 1
  if (!Number.isSafeInteger(concurrency) || concurrency < 1 || concurrency > MAX_WORKFLOW_CHILD_SETTLE_CONCURRENCY) throw new WorkflowDefinitionError(`Workflow child settle concurrency must be an integer from 1 to ${MAX_WORKFLOW_CHILD_SETTLE_CONCURRENCY}`)
  const ended = await store.listUnsettledChildren(limit, io)
  let settled = 0
  let skipped = 0
  // One parent's children settle in listed order (one at a time); different parents settle side by side.
  const byParent = new Map<string, typeof ended[number][]>()
  for (const child of ended) {
    const outcome = childOutcome(child)
    const parentId = child.parentId
    const key = child.childKey
    if (outcome === null || typeof parentId !== "string" || typeof key !== "string" || child.id !== workflowChildId(parentId, key)) { skipped++; continue }
    const group = byParent.get(parentId)
    if (group === undefined) byParent.set(parentId, [child])
    else group.push(child)
  }
  const groups = [...byParent.values()]
  let next = 0
  let failure: { readonly error: unknown } | undefined
  const worker = async (): Promise<void> => {
    while (failure === undefined && next < groups.length) {
      for (const child of groups[next++]!) {
        try {
          await store.deliverSignal(issueChildResultDelivery(child.parentId as string, child, child.childKey as string, childOutcome(child)!), args.now, io)
          await store.markChildSettled(child.id, io)
          settled++
        } catch (error) {
          failure ??= { error }
          return
        }
      }
    }
  }
  await Promise.all(Array.from({ length: Math.min(concurrency, Math.max(1, groups.length)) }, () => worker()))
  if (failure !== undefined) throw failure.error
  return Object.freeze({ settled, skipped })
}

/**
 * Builds the typed result for a parent step resumed by a child result signal. It trusts the child's durable row, never the signal's payload:
 * the receipt must be the one core issued for exactly this child (id and name), and the row must be an ended child of THIS parent, in the
 * parent's scope. Returns null for anything else, which the dispatcher turns into a closed failure.
 */
export function buildWorkflowChildResult(parent: Pick<WorkflowInstance, "id" | "executionScope">, signal: Pick<WorkflowSignal, "id" | "name">, child: WorkflowInstance | null): WorkflowChildResult | null {
  const key = workflowChildKeyOfSignalName(signal.name)
  if (key === null || child === null) return null
  if (signal.id !== workflowChildId(parent.id, key) || child.id !== signal.id || child.parentId !== parent.id || child.childKey !== key) return null
  if (!executionScopesEqual(child.executionScope, parent.executionScope)) return null
  const outcome = childOutcome(child)
  if (outcome === null) return null
  return Object.freeze({ key, childId: child.id, outcome, variables: child.variables, failure: child.failure ?? null })
}
