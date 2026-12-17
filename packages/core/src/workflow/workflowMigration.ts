import { cloneAndFreezeDefinition } from "../kernel/definitionIntegrity"
import { resolveRunAuthority } from "../security/durableExecutionAuthority"
import type { WorkflowInstance, WorkflowStatus } from "./types"
import type { StartWorkflowInput, WorkflowStore } from "./store"
import { assertWorkflowDurableValue } from "./workflowDefinition"
import { WorkflowDefinitionError, WorkflowStateError, WorkflowVersionError } from "./workflowErrors"
import type { WorkflowRegistry } from "./workflowRegistry"
import type { IoContext } from "../operation/deadline"

/**
 * Statuses an instance may be migrated from. A `compensating` instance is refused on purpose: its compensations must run on the definition
 * that pushed them. Terminal instances are done and have nothing left to run.
 */
export const WORKFLOW_MIGRATABLE_STATUSES: readonly WorkflowStatus[] = Object.freeze(["pending", "running", "waiting"])

/**
 * An explicit, upcasted move of one instance to a newer definition version, computed once by `planWorkflowMigration` from the instance
 * as it was read. A store applies it only as a compare-and-set on that read (`expectedRevision`, `fromVersion`), so it cannot rewrite an
 * instance a worker claimed or changed meanwhile. Only a plan issued by core is accepted: a literal, spread copy, JSON round trip or
 * cast is refused (`assertIssuedWorkflowMigrationPlan`).
 */
export interface WorkflowMigrationPlan {
  readonly instanceId: string
  readonly workflowType: string
  readonly fromVersion: number
  readonly toVersion: number
  /** The revision the instance was read at; the store changes the row only while it still has this revision. */
  readonly expectedRevision: number
  /** The instance's variables upcast from `fromVersion` to `toVersion` and decoded by the target definition. */
  readonly variables: Readonly<Record<string, unknown>>
}

const issuedPlans = new WeakSet<object>()

export function isIssuedWorkflowMigrationPlan(value: unknown): value is WorkflowMigrationPlan {
  return issuedPlans.has(value as object)
}

/** Stores call this before applying a migration: only a plan issued by `planWorkflowMigration` (never caller data) is persisted. */
export function assertIssuedWorkflowMigrationPlan(value: unknown): asserts value is WorkflowMigrationPlan {
  if (!isIssuedWorkflowMigrationPlan(value)) throw new WorkflowDefinitionError("A workflow migration must be a plan issued by planWorkflowMigration; caller-supplied plan data is never trusted")
}

export interface PlanWorkflowMigrationArgs {
  readonly instance: WorkflowInstance
  readonly registry: WorkflowRegistry
  readonly toVersion: number
}

/**
 * Plans moving an instance to a newer definition version. Fails closed (never a partial plan):
 * - `WorkflowStateError` when the instance is terminal or compensating;
 * - `WorkflowVersionError` when the target is not a newer registered version, no upcaster chain reaches it, the upcast state does not
 *   decode, or the instance's current step (or a step it would compensate) is not defined by the target;
 * - `DurableExecutionAuthorityError` when the instance has no authority or its authority does not allow the target version.
 * The upcast is deterministic and runs here, before any write; the store only compares and sets.
 */
export function planWorkflowMigration(args: PlanWorkflowMigrationArgs): WorkflowMigrationPlan {
  const { instance, registry, toVersion } = args
  if (!WORKFLOW_MIGRATABLE_STATUSES.includes(instance.status)) throw new WorkflowStateError(`A ${instance.status} workflow instance cannot be migrated`, { status: instance.status })
  if (!Number.isSafeInteger(toVersion) || toVersion < 1) throw new WorkflowVersionError("Workflow target version must be a positive integer")
  if (toVersion === instance.workflowVersion) throw new WorkflowVersionError(`Workflow migration refused: the instance is already on ${instance.workflowType}@${toVersion}. Fix: choose a target version higher than the instance version.`)
  if (toVersion < instance.workflowVersion) throw new WorkflowVersionError(`Workflow migration refused: ${instance.workflowType}@${instance.workflowVersion} cannot move down to ${toVersion}, because upcasters only go forward. Fix: choose a higher target version.`)
  const target = registry.get(instance.workflowType, toVersion)
  if (!target) throw new WorkflowVersionError(`Workflow migration refused: ${instance.workflowType}@${toVersion} is not registered. Fix: register that definition version before migrating to it.`)
  // The authority decides which versions may run the instance; a migration never widens it.
  resolveRunAuthority({ stored: instance.authority, recordScope: instance.executionScope, runDefinitionVersion: toVersion })
  const decoded = registry.decode(instance.workflowType, instance.workflowVersion, instance.variables, toVersion)
  if (decoded.definition !== target) throw new WorkflowVersionError(`Workflow registry resolved ${instance.workflowType}@${toVersion} inconsistently, so the migration is refused. Fix: register one definition per type and version, and use the registry that holds them.`)
  assertWorkflowDurableValue(decoded.variables)
  if (!Object.hasOwn(target.steps, instance.currentStep)) throw new WorkflowVersionError(`Workflow migration refused: ${instance.workflowType}@${toVersion} does not define the current step "${instance.currentStep}", so the instance could not continue. Fix: keep the step in the new version, or move the instance when it is at a step both versions define.`)
  for (const step of instance.compensationStack) {
    if (!Object.hasOwn(target.steps, step) || typeof target.steps[step]!.compensate !== "function") throw new WorkflowVersionError(`Workflow migration refused: ${instance.workflowType}@${toVersion} cannot compensate step "${step}", which the instance already ran. Fix: keep the step with a compensate handler in the new version.`)
  }
  const plan: WorkflowMigrationPlan = Object.freeze({
    instanceId: instance.id, workflowType: instance.workflowType, fromVersion: instance.workflowVersion, toVersion,
    expectedRevision: instance.revision, variables: cloneAndFreezeDefinition(decoded.variables, true),
  })
  issuedPlans.add(plan)
  return plan
}

/**
 * Starts an instance only on a definition version this registry holds (and only at a step that version defines), so an instance is never
 * pinned to a version no worker built from this registry could run.
 */
export async function startRegisteredWorkflow(args: { readonly store: Pick<WorkflowStore, "start">; readonly registry: WorkflowRegistry }, input: StartWorkflowInput, io?: IoContext): Promise<WorkflowInstance> {
  const definition = args.registry.get(input.workflowType, input.workflowVersion)
  if (!definition) throw new WorkflowVersionError(`Workflow start refused: ${input.workflowType}@${input.workflowVersion} is not registered. Fix: register that definition version before starting instances of it.`)
  if (!Object.hasOwn(definition.steps, input.initialStep)) throw new WorkflowVersionError(`Workflow start refused: ${input.workflowType}@${input.workflowVersion} does not define the initial step "${input.initialStep}". Fix: start at a step the definition declares.`)
  return await args.store.start(input, io)
}
