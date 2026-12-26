import { ConfigurationError, ConflictError, ForbiddenError, NotFoundError, ValidationError } from "../domain/errors"
import { executionScopesEqual, type ExecutionScope } from "../domain/executionScope"
import type { RequestContext } from "../domain/requestContext"
import { freezeRequestContext } from "../domain/requestContext"
import { validateAdminPage } from "../domain/adminPaging"
import { sequenceRetentionCutoff } from "../sequence/retention"
import { PRUNE_COUNT_CAP, type PruneCount } from "../operation/pruneCount"
import { validateOutboxPrune } from "../events/durability/deliveryRetention"
import { validateJobPrune } from "../execution/jobRetention"
import { jobProgressRetentionPrune, jobRetentionPrune, outboxRetentionPrune, outboxTableRetentionPrune, sequenceRetentionPrune, temporalRetentionPrune, workflowInstanceRetentionPrune, workflowSignalRetentionPrune } from "../execution/retentionPrunes"
import { DEFAULT_RETENTION_MAX_BATCHES, createRetentionRunner, type RetentionPrune } from "../execution/retentionRunner"
import type { JobRequester } from "../execution/types"
import { createOperation } from "../operation/createOperation"
import { createExecutionDeadline, type ExecutionDeadline, type IoContext } from "../operation/deadline"
import { guardIo, type IoGuardBinding } from "../operation/ioGuard"
import { IO_PORT_SPECS } from "../operation/ioPorts"
import type { AtomicBatchPreparationContext, OperationDefinition } from "../operation/operationDefinition"
import type { AtomicBatchCommand } from "../persistence/atomicBatchCommands"
import type { PersistenceProvider } from "../persistence/provider"
import { DEFAULT_ADMIN_TIMEOUT_MS, MAX_ADMIN_TIMEOUT_MS, SCHEMA_ADMIN_IO, checkJobPorts, checkOutboxPorts, checkSchemaPorts, checkSequencePorts, checkTemporalPorts, checkWorkflowPorts, type AdminBatchPlan, type AdminJobPorts, type AdminOutboxPorts, type AdminSchemaPorts, type AdminSequencePorts, type AdminTemporalPorts, type AdminWorkflowPorts, type OperationsConfig } from "./config"
import type { AdminAction, AdminActionName, AdminChangeResult, AdminJobScope, AdminPage, AdminPruneResult, AdminResult, JobView, OutboxView, SchemaRequest, WorkflowView } from "./types"
import { DESTRUCTIVE_ADMIN_ACTIONS, isDestructiveAdminAction, isDryRun, parseAdminAction } from "./validate"
import { PRUNE_ADMIN_ACTIONS, runPruneInBatches } from "./pruneBatches"
import { jobView, outboxView, workflowView } from "./views"
import { DurableExecutionAuthorityError } from "../security/durableExecutionAuthority"
import { WorkflowStateError, WorkflowVersionError } from "../workflow/workflowErrors"
import { planWorkflowMigration, type WorkflowMigrationPlan } from "../workflow/workflowMigration"
import { MAX_WORKFLOW_CHILDREN_PER_PARENT, canListWorkflowChildren } from "../workflow/childWorkflows"

/** Children `workflows.get` lists for one instance: the child limit allows at most this many per parent. */
const MAX_ADMIN_CHILDREN = MAX_WORKFLOW_CHILDREN_PER_PARENT

/** The operation key an action runs as: the operator's route and the audit trail name it. */
export function adminOperationKey(action: AdminActionName): string { return `xonava.admin.${action}` }

export interface AdminRunOptions {
  /** Cancels the run: before its I/O starts, between prune batches, and inside drivers that honour the signal. SIGINT in the CLI. */
  readonly signal?: AbortSignal
  /** Deadline of this action in milliseconds; defaults to the config's `defaultTimeoutMs`. */
  readonly timeoutMs?: number
}

export interface AdminRunner {
  /**
   * Validates the action, resolves the operator, and runs the action as an operation under that identity: the application's
   * authorizer decides, the store call runs through the application's own port on the operation's own transaction, and the audit
   * record is written in that same transaction: a failed audit write rolls the store change back.
   */
  run(action: unknown, options?: AdminRunOptions): Promise<AdminResult>
}

interface Run {
  readonly request: RequestContext
  readonly io: IoContext
  readonly binding: IoGuardBinding
  readonly deadline: ExecutionDeadline
  readonly now: () => Date
  /** The persistence of this operation: ports are bound to it, so their writes join the operation's transaction. */
  readonly persistence: PersistenceProvider
  /**
   * Set when the action runs as a semantic atomic batch (a persistence provider without interactive transactions): a change is
   * planned through the ports' `batch` planners and its commands are collected here instead of being written by the stores.
   */
  readonly plan?: AtomicBatchCommand[]
}

/** The commands of a planned change join the operation's batch, in order; the plan's result is what the action reports on commit. */
function planned<T>(run: Run, plan: AdminBatchPlan<T>): T {
  run.plan!.push(...plan.commands)
  return plan.result
}

function batchPlanners<T>(planners: T | undefined, what: string): T {
  if (planners === undefined) throw new ConfigurationError(`The operations config plans no ${what}, so the action is unavailable. Fix: add ${what} to the operations config.`)
  return planners
}

/** What a planned prune reports: one batch ran, it is drained when it found nothing more than it deleted. */
function plannedPruneResult(target: string, outcome: { readonly deleted: number; readonly drained: boolean }): AdminPruneResult {
  return { target, deleted: outcome.deleted, batches: 1, moreRemaining: !outcome.drained, stoppedBy: outcome.drained ? "drained" : "batches" }
}

function guard<T extends object>(port: T, spec: object, run: Run): T { return guardIo(port, spec as never, run.binding) }

function jobRequester(request: RequestContext, scope: AdminJobScope | undefined): JobRequester {
  const own = request.scope
  const actorId = request.identity.actor.id
  let target: AdminJobScope
  if (scope !== undefined) target = scope
  else if (own.kind === "tenant") target = { kind: "tenant", tenantId: own.tenantId }
  else if (own.kind === "platform") target = { kind: "platform" }
  else if (own.kind === "system") target = { kind: "system" }
  else throw new ValidationError("scope is required for an operator whose own scope is an application")
  if (own.kind === "tenant" && !(target.kind === "tenant" && target.tenantId === own.tenantId)) throw new ForbiddenError("A tenant operator may administer its own tenant's jobs only")
  if (target.kind === "tenant") return { scope: "tenant", tenantId: target.tenantId, actorId }
  return target.kind === "platform" ? { scope: "platform", actorId } : { scope: "system" }
}

/** A tenant operator reaches only its own scope; every other operator is limited by the application's authorizer alone. */
function inReach(request: RequestContext, scope: ExecutionScope): boolean {
  return request.scope.kind !== "tenant" || executionScopesEqual(request.scope, scope)
}

function pruneBuildFailure(error: unknown): never {
  if (error instanceof ConfigurationError) throw new ValidationError(error.message)
  throw error
}

async function runPrune(target: string, build: () => RetentionPrune, maxBatches: number | undefined, run: Run): Promise<AdminPruneResult> {
  let prune: RetentionPrune
  try { prune = build(); prune.validate?.() } catch (error) { return pruneBuildFailure(error) }
  const remainingMs = Math.max(1, run.deadline.expiresAt.getTime() - run.now().getTime())
  const runner = createRetentionRunner({ prunes: [prune], maxBatchesPerPrune: maxBatches ?? DEFAULT_RETENTION_MAX_BATCHES, maxDurationMsPerPrune: remainingMs, now: () => run.now().getTime() })
  const report = (await runner.run(run.io.signal === undefined ? {} : { signal: run.io.signal })).prunes[0]!
  const result: AdminPruneResult = {
    target, deleted: report.deleted, batches: report.batches, moreRemaining: report.moreRemaining, stoppedBy: report.stoppedBy,
    ...(report.undelivered === undefined ? {} : { undelivered: report.undelivered }),
    ...(report.error === undefined ? {} : { error: report.error }),
  }
  return result
}

/** A dry run is a read, so it carries no plan; on ports that plan atomic batches (D1) it counts through the planner, as the real run selects through it. */
function plansDryRun(action: AdminAction, binding: { readonly joinsOperationTransaction: boolean; readonly atomicBatch?: boolean } | undefined): boolean {
  return isDryRun(action) && binding !== undefined && !binding.joinsOperationTransaction && binding.atomicBatch === true
}

/** What a dry run reports when the store cannot answer it: a refusal that says what to do, never a guess. */
function cannotCount(what: string): never {
  const why = what === "outbox table retention port" ? " (an old row is deleted only when the delivery store reports its message published, which is known only by reading and checking each row, so no bounded count can match the real prune)" : ""
  throw new ConfigurationError(`The ${what} cannot count what a prune would delete${why}, so a dry run cannot report it. Fix: use a store or planner that implements countPrunable (the framework's PostgreSQL and MySQL stores do), or run the prune with --yes instead.`)
}

/** The dry-run report: the bounds the real run would use and how many rows its own selection holds now, at most the cap. */
function dryRunReport(target: string, window: Record<string, string | number>, limit: number, maxBatches: number | undefined, counted: PruneCount): AdminPruneResult {
  return {
    target, deleted: 0, batches: 0, moreRemaining: false, stoppedBy: "dry-run", dryRun: true, window: { ...window, limit, maxBatches: maxBatches ?? DEFAULT_RETENTION_MAX_BATCHES },
    wouldDelete: counted.count, ...(counted.capped ? { wouldDeleteCapped: true as const } : {}),
  }
}

/**
 * What a dry run of a prune reports: the same validation as a real run (the window, the limit, the cutoff period of a sequence), the
 * bounds it would use, and the number of rows the store's own selection holds now (the real prune's conditions, window and clock),
 * capped so it stays cheap on a large table. It deletes and locks nothing. The number is a snapshot: rows that change before the real
 * run change what it deletes.
 */
async function dryRunPrune(target: string, what: string, build: () => RetentionPrune, window: Readonly<Record<string, number | string | (() => string)>>, maxBatches: number | undefined, run: Run): Promise<AdminPruneResult> {
  let prune: RetentionPrune
  try { prune = build(); prune.validate?.() } catch (error) { return pruneBuildFailure(error) }
  const resolved: Record<string, string | number> = {}
  try { for (const [key, value] of Object.entries(window)) resolved[key] = typeof value === "function" ? value() : value } catch (error) { return pruneBuildFailure(error) }
  if (prune.count === undefined) return cannotCount(what)
  return dryRunReport(target, resolved, prune.limit, maxBatches, await prune.count(PRUNE_COUNT_CAP, run.io))
}

function leaseLive(job: { readonly leaseOwner: string | null; readonly leaseExpiresAt: Date | null }, now: Date): boolean {
  return job.leaseOwner !== null && job.leaseExpiresAt !== null && job.leaseExpiresAt.getTime() > now.getTime()
}

function noPorts(group: string): never { throw new ConfigurationError(`The operations config exposes no ${group} ports, so the action is unavailable. Fix: add the ${group} ports to the operations config.`) }
function noPort(name: string): never { throw new ConfigurationError(`The operations config exposes no ${name}, so the action is unavailable. Fix: add ${name} to the operations config.`) }

type Handler<K extends AdminActionName> = (action: Extract<AdminAction, { action: K }>, config: OperationsConfig, run: Run) => Promise<AdminResult>
type Handlers = { readonly [K in AdminActionName]: Handler<K> }

function jobPorts(config: OperationsConfig, run: Run): AdminJobPorts { return checkJobPorts((config.jobs ?? noPorts("job")).bind(run.persistence)) }
function workflowPorts(config: OperationsConfig, run: Run): AdminWorkflowPorts { return checkWorkflowPorts((config.workflows ?? noPorts("workflow")).bind(run.persistence)) }
function temporalPorts(config: OperationsConfig, run: Run): AdminTemporalPorts { return checkTemporalPorts((config.temporal ?? noPorts("temporal")).bind(run.persistence)) }
function sequencePorts(config: OperationsConfig, run: Run): AdminSequencePorts { return checkSequencePorts((config.sequence ?? noPorts("sequence")).bind(run.persistence)) }
function outboxPorts(config: OperationsConfig, run: Run): AdminOutboxPorts { return checkOutboxPorts((config.outbox ?? noPorts("outbox")).bind(run.persistence)) }

function schemaPorts(config: OperationsConfig): AdminSchemaPorts { return checkSchemaPorts(config.schema ?? noPorts("schema")) }

const schemaRequest = (action: SchemaRequest): SchemaRequest => (action.domains === undefined ? {} : { domains: action.domains })

const handlers: Handlers = {
  // The migrator runs on a connection of its own, so a schema change never joins the operation's transaction. The audit record of
  // `schema.apply` is written after the change, in the operation's transaction (see docs/reference/cli.md, "Audit").
  async "schema.status"(action, config, run) { return guard(schemaPorts(config), SCHEMA_ADMIN_IO, run).status(schemaRequest(action)) },
  async "schema.apply"(action, config, run) { return guard(schemaPorts(config), SCHEMA_ADMIN_IO, run).apply(schemaRequest(action)) },
  async "jobs.list"(action, config, run) {
    const ports = jobPorts(config, run)
    const page = validateAdminPage(action)
    const result = await guard(ports.admin, IO_PORT_SPECS.jobAdmin, run).list({
      requester: jobRequester(run.request, action.scope), limit: page.limit,
      ...(action.status === undefined ? {} : { status: action.status }), ...(action.jobType === undefined ? {} : { jobType: action.jobType }), ...(page.cursor === undefined ? {} : { cursor: page.cursor }),
    })
    return { rows: result.jobs.map((job) => jobView(job, { includePayload: action.includePayload === true })), pageInfo: { nextCursor: result.nextCursor, limit: page.limit } } satisfies AdminPage<JobView>
  },
  async "jobs.get"(action, config, run) {
    const ports = jobPorts(config, run)
    const job = await guard(ports.store, IO_PORT_SPECS.jobStore, run).getById({ id: action.jobId, requester: jobRequester(run.request, action.scope) })
    if (job === null) throw new NotFoundError("Job not found")
    return jobView(job, { includePayload: action.includePayload === true })
  },
  async "jobs.retry"(action, config, run) {
    const ports = jobPorts(config, run)
    const requester = jobRequester(run.request, action.scope)
    const job = await guard(ports.store, IO_PORT_SPECS.jobStore, run).getById({ id: action.jobId, requester })
    if (job === null) throw new NotFoundError("Job not found")
    // The store decides in one compare-and-set on status and scope; a job a worker holds is never in a requeueable status.
    const outcome = run.plan === undefined
      ? await guard(ports.admin, IO_PORT_SPECS.jobAdmin, run).requeue({ jobId: action.jobId, requester })
      : planned(run, await guard(batchPlanners(ports.batch, "job batch planners"), IO_PORT_SPECS.jobAdminBatch, run).requeue({ job, requester, now: run.now() }))
    return outcome.applied ? { applied: true } : { applied: false, reason: outcome.reason ?? "INVALID_STATE", status: job.status }
  },
  async "jobs.cancel"(action, config, run) {
    const ports = jobPorts(config, run)
    const requester = jobRequester(run.request, action.scope)
    const store = guard(ports.store, IO_PORT_SPECS.jobStore, run)
    const job = await store.getById({ id: action.jobId, requester })
    if (job === null) throw new NotFoundError("Job not found")
    // A held lease is the owner's fence. The store's cancel clears it, so the owner's next fenced write is refused, but whatever the
    // owner already did stays done: cancelling a leased job is its own explicit decision.
    if (leaseLive(job, run.now()) && action.force !== true) {
      throw new ConflictError(`Job is held by worker "${job.leaseOwner}" until ${job.leaseExpiresAt!.toISOString()}; cancelling fences that worker out. Pass force to cancel anyway.`)
    }
    const reason = action.reason === undefined ? {} : { reason: action.reason }
    const outcome = run.plan === undefined
      ? await store.cancel({ jobId: action.jobId, requester, ...reason })
      : planned(run, await guard(batchPlanners(ports.batch, "job batch planners"), IO_PORT_SPECS.jobAdminBatch, run).cancel({ job, requester, now: run.now(), ...reason }))
    return outcome.applied ? { applied: true } : { applied: false, reason: outcome.reason ?? "INVALID_STATE", status: job.status }
  },
  async "jobs.prune"(action, config, run) {
    if (run.plan !== undefined || plansDryRun(action, config.jobs)) {
      const planners = batchPlanners(jobPorts(config, run).batch, "job batch planners")
      let window: { completedTtlMs: number; limit: number }
      try { window = validateJobPrune({ completedTtlMs: action.olderThanMs, ...(action.limit === undefined ? {} : { limit: action.limit }) }) } catch (error) { return pruneBuildFailure(error) }
      if (action.dryRun === true) {
        const guarded = guard(planners, IO_PORT_SPECS.jobAdminBatch, run)
        if (typeof guarded.countPrunable !== "function") return cannotCount("job batch planners")
        return dryRunReport("jobs", { olderThanMs: action.olderThanMs }, window.limit, action.maxBatches, await guarded.countPrunable({ ...window, cap: PRUNE_COUNT_CAP, now: run.now() }))
      }
      return plannedPruneResult("jobs", planned(run, await guard(planners, IO_PORT_SPECS.jobAdminBatch, run).prune({ ...window, now: run.now() })))
    }
    const store = (config.jobs === undefined ? undefined : jobPorts(config, run).retention) ?? noPort("job retention port")
    const build = () => jobRetentionPrune(guard(store, IO_PORT_SPECS.jobRetention, run), { completedTtlMs: action.olderThanMs, ...(action.limit === undefined ? {} : { limit: action.limit }) })
    if (action.dryRun === true) return dryRunPrune("jobs", "job retention port", build, { olderThanMs: action.olderThanMs }, action.maxBatches, run)
    return runPrune("jobs", build, action.maxBatches, run)
  },
  async "jobs.prune-progress"(action, config, run) {
    const store = (config.jobs === undefined ? undefined : jobPorts(config, run).progressRetention) ?? noPort("job progress retention port")
    const build = () => jobProgressRetentionPrune(guard(store, IO_PORT_SPECS.jobRetention, run), action.limit === undefined ? {} : { limit: action.limit })
    if (action.dryRun === true) return dryRunPrune("job-progress", "job progress retention port", build, {}, action.maxBatches, run)
    return runPrune("job-progress", build, action.maxBatches, run)
  },
  async "workflows.list"(action, config, run) {
    const ports = workflowPorts(config, run)
    const own = run.request.scope
    if (own.kind === "tenant" && action.scope !== undefined && !executionScopesEqual(own, action.scope)) throw new ForbiddenError("A tenant operator may list its own tenant's workflows only")
    const scope = own.kind === "tenant" ? own : action.scope
    const page = validateAdminPage(action)
    const result = await guard(ports.admin, IO_PORT_SPECS.workflowAdmin, run).list({
      limit: page.limit, ...(action.status === undefined ? {} : { status: action.status }), ...(action.workflowType === undefined ? {} : { workflowType: action.workflowType }),
      ...(action.workflowVersion === undefined ? {} : { workflowVersion: action.workflowVersion }), ...(scope === undefined ? {} : { scope }), ...(page.cursor === undefined ? {} : { cursor: page.cursor }),
    })
    return { rows: result.instances.map((instance) => workflowView(instance, { includeVariables: action.includeVariables === true })), pageInfo: { nextCursor: result.nextCursor, limit: page.limit } } satisfies AdminPage<WorkflowView>
  },
  async "workflows.get"(action, config, run) {
    const ports = workflowPorts(config, run)
    const instance = await guard(ports.store, IO_PORT_SPECS.workflowStore, run).get(action.instanceId)
    if (instance === null || !inReach(run.request, instance.executionScope)) throw new NotFoundError("Workflow not found")
    // An operator sees the parent link and the children, read through the store's own child port (not every store has one).
    const children = canListWorkflowChildren(ports.store) ? await guard(ports.store, { listChildren: IO_PORT_SPECS.workflowChildStore.listChildren }, run).listChildren(instance.id, MAX_ADMIN_CHILDREN) : undefined
    return workflowView(instance, { includeVariables: action.includeVariables === true, ...(children === undefined ? {} : { children }) })
  },
  async "workflows.retry"(action, config, run) {
    const ports = workflowPorts(config, run)
    const instance = await guard(ports.store, IO_PORT_SPECS.workflowStore, run).get(action.instanceId)
    if (instance === null || !inReach(run.request, instance.executionScope)) throw new NotFoundError("Workflow not found")
    // Compare-and-set on the status and the revision the store read: a worker that claimed or changed it meanwhile wins.
    const applied = run.plan === undefined
      ? await guard(ports.admin, IO_PORT_SPECS.workflowAdmin, run).reopenCompensation(action.instanceId, run.now())
      : planned(run, await guard(batchPlanners(ports.batch, "workflow batch planners"), IO_PORT_SPECS.workflowAdminBatch, run).reopenCompensation({ instance, now: run.now() }))
    return applied ? { applied: true } : { applied: false, reason: "INVALID_STATE", status: instance.status }
  },
  async "workflows.migrate"(action, config, run) {
    const ports = workflowPorts(config, run)
    const instance = await guard(ports.store, IO_PORT_SPECS.workflowStore, run).get(action.instanceId)
    if (instance === null || !inReach(run.request, instance.executionScope)) throw new NotFoundError("Workflow not found")
    const registry = ports.registry ?? noPort("workflow registry")
    // The upcast and every precondition run here, before any write: the store only compares and sets what core planned.
    let plan: WorkflowMigrationPlan
    try { plan = planWorkflowMigration({ instance, registry, toVersion: action.toVersion }) } catch (error) {
      if (error instanceof WorkflowStateError) return { applied: false, reason: "INVALID_STATE", status: instance.status }
      if (error instanceof DurableExecutionAuthorityError) return { applied: false, reason: error.code, status: instance.status }
      if (error instanceof WorkflowVersionError) throw new ValidationError(error.message)
      throw error
    }
    // Compare-and-set on the revision and version read: a worker that claimed or changed the instance meanwhile wins, and the plan is not applied.
    const applied = run.plan === undefined
      ? await (ports.admin.migrateVersion === undefined ? noPort("workflow migration port") : guard(ports.admin, IO_PORT_SPECS.workflowAdmin, run).migrateVersion!(plan, run.now()))
      : planned(run, await guard(batchPlanners(ports.batch, "workflow batch planners"), IO_PORT_SPECS.workflowAdminBatch, run).migrateVersion!({ instance, plan, now: run.now() }))
    return applied ? { applied: true, fromVersion: plan.fromVersion, toVersion: plan.toVersion } : { applied: false, reason: "INVALID_STATE", status: instance.status }
  },
  async "workflows.cancel"(action, config, run) {
    const ports = workflowPorts(config, run)
    const store = guard(ports.store, IO_PORT_SPECS.workflowStore, run)
    const instance = await store.get(action.instanceId)
    if (instance === null || !inReach(run.request, instance.executionScope)) throw new NotFoundError("Workflow not found")
    // The store's cancel is the one transition (compensate what completed, or cancel at once) and fences a worker that holds the instance.
    const applied = await store.cancel(action.instanceId, run.now())
    return applied ? { applied: true } : { applied: false, reason: "INVALID_STATE", status: instance.status }
  },
  async "workflows.prune-signals"(action, config, run) {
    const store = (config.workflows === undefined ? undefined : workflowPorts(config, run).signalRetention) ?? noPort("workflow signal retention port")
    const build = () => workflowSignalRetentionPrune(guard(store, IO_PORT_SPECS.workflowSignalRetention, run), { olderThanMs: action.olderThanMs, ...(action.limit === undefined ? {} : { limit: action.limit }) })
    if (action.dryRun === true) return dryRunPrune("workflow-signals", "workflow signal retention port", build, { olderThanMs: action.olderThanMs }, action.maxBatches, run)
    return runPrune("workflow-signals", build, action.maxBatches, run)
  },
  async "workflows.prune-instances"(action, config, run) {
    const store = (config.workflows === undefined ? undefined : workflowPorts(config, run).instanceRetention) ?? noPort("workflow instance retention port")
    const options = { olderThanMs: action.olderThanMs, ...(action.limit === undefined ? {} : { limit: action.limit }) }
    const build = () => workflowInstanceRetentionPrune(guard(store, IO_PORT_SPECS.workflowInstanceRetention, run), options)
    if (action.dryRun === true) return dryRunPrune("workflow-instances", "workflow store", build, { olderThanMs: action.olderThanMs }, action.maxBatches, run)
    return runPrune("workflow-instances", build, action.maxBatches, run)
  },
  async "temporal.prune"(action, config, run) {
    const store = (config.temporal === undefined ? undefined : temporalPorts(config, run).retention) ?? noPort("temporal retention port")
    const options = { olderThanMs: action.olderThanMs, ...(action.limit === undefined ? {} : { limit: action.limit }) }
    const build = () => temporalRetentionPrune(guard(store, IO_PORT_SPECS.temporalRetention, run), options)
    if (action.dryRun === true) return dryRunPrune("temporal-history", "temporal store", build, { olderThanMs: action.olderThanMs }, action.maxBatches, run)
    return runPrune("temporal-history", build, action.maxBatches, run)
  },
  async "sequence.prune"(action, config, run) {
    const ports = config.sequence === undefined ? noPorts("sequence") : sequencePorts(config, run)
    const definition = ports.definitions.find((candidate) => candidate.name === action.name)
    if (definition === undefined) throw new ValidationError(`Sequence "${action.name}" is not one of the sequences the operations config declares, so nothing was pruned. Fix: add its definition to the sequence ports, or use a declared name.`)
    const options = { definition, keepPeriods: action.keepPeriods, now: run.now, ...(action.limit === undefined ? {} : { limit: action.limit }) }
    const build = () => sequenceRetentionPrune(guard(ports.retention, IO_PORT_SPECS.sequenceRetention, run), options)
    const target = `sequence:${action.name}`
    if (action.dryRun === true) return dryRunPrune(target, "sequence store", build, { keepPeriods: action.keepPeriods, beforePeriod: () => sequenceRetentionCutoff(definition, action.keepPeriods, run.now()) }, action.maxBatches, run)
    return runPrune(target, build, action.maxBatches, run)
  },
  async "outbox.list"(action, config, run) {
    const ports = outboxPorts(config, run)
    const own = run.request.scope
    if (own.kind === "tenant" && action.scopeId !== undefined && action.scopeId !== run.request.scopeId) throw new ForbiddenError("A tenant operator may list its own tenant's outbox deliveries only")
    const scopeId = own.kind === "tenant" ? run.request.scopeId : action.scopeId
    const page = validateAdminPage(action)
    const result = await guard(ports.admin, IO_PORT_SPECS.outboxAdmin, run).list({
      limit: page.limit, ...(action.state === undefined ? {} : { state: action.state }), ...(scopeId === undefined ? {} : { scopeId }), ...(page.cursor === undefined ? {} : { cursor: page.cursor }),
    })
    return { rows: result.records.map((record) => outboxView(record, { includePayload: action.includePayload === true })), pageInfo: { nextCursor: result.nextCursor, limit: page.limit } } satisfies AdminPage<OutboxView>
  },
  async "outbox.get"(action, config, run) {
    const ports = outboxPorts(config, run)
    const record = run.request.scope.kind === "tenant" && action.scopeId !== run.request.scopeId ? null : await guard(ports.store, IO_PORT_SPECS.outboxStore, run).get({ messageId: action.messageId, scopeId: action.scopeId })
    if (record === null) throw new NotFoundError("Outbox delivery not found")
    return outboxView(record, { includePayload: action.includePayload === true })
  },
  async "outbox.retry"(action, config, run) {
    const ports = outboxPorts(config, run)
    const key = { messageId: action.messageId, scopeId: action.scopeId }
    const record = run.request.scope.kind === "tenant" && action.scopeId !== run.request.scopeId ? null : await guard(ports.store, IO_PORT_SPECS.outboxStore, run).get(key)
    if (record === null) throw new NotFoundError("Outbox delivery not found")
    if (run.plan !== undefined) {
      const applied = planned(run, await guard(batchPlanners(ports.batch, "outbox batch planners"), IO_PORT_SPECS.outboxAdminBatch, run).requeue({ key }))
      return applied ? { applied: true } : { applied: false, reason: "INVALID_STATE", status: record.state }
    }
    try {
      await guard(ports.admin, IO_PORT_SPECS.outboxAdmin, run).requeue(key)
    } catch (error) {
      // The atomic transition refused it: another state (a live claim's owner holds the fence; a published delivery is never re-sent).
      if (error instanceof ConflictError) return { applied: false, reason: "INVALID_STATE", status: record.state }
      throw error
    }
    return { applied: true }
  },
  async "outbox.prune"(action, config, run) {
    if (run.plan !== undefined || plansDryRun(action, config.outbox)) {
      const planners = batchPlanners(outboxPorts(config, run).batch, "outbox batch planners")
      let window: { ttlMs: number; limit: number }
      try { window = validateOutboxPrune({ publishedTtlMs: action.publishedTtlMs, ...(action.limit === undefined ? {} : { limit: action.limit }) }) } catch (error) { return pruneBuildFailure(error) }
      if (action.dryRun === true) {
        const guarded = guard(planners, IO_PORT_SPECS.outboxAdminBatch, run)
        if (typeof guarded.countPrunable !== "function") return cannotCount("outbox batch planners")
        return dryRunReport("outbox", { publishedTtlMs: action.publishedTtlMs }, window.limit, action.maxBatches, await guarded.countPrunable({ limit: window.limit, publishedTtlMs: window.ttlMs, cap: PRUNE_COUNT_CAP, now: run.now() }))
      }
      return plannedPruneResult("outbox", planned(run, await guard(planners, IO_PORT_SPECS.outboxAdminBatch, run).prune({ limit: window.limit, publishedTtlMs: window.ttlMs, now: run.now() })))
    }
    const store = (config.outbox === undefined ? undefined : outboxPorts(config, run).retention) ?? noPort("outbox retention port")
    const build = () => outboxRetentionPrune(guard(store, IO_PORT_SPECS.deliveryRetention, run), { publishedTtlMs: action.publishedTtlMs, ...(action.limit === undefined ? {} : { limit: action.limit }) })
    if (action.dryRun === true) return dryRunPrune("outbox", "outbox retention port", build, { publishedTtlMs: action.publishedTtlMs }, action.maxBatches, run)
    return runPrune("outbox", build, action.maxBatches, run)
  },
  async "outbox.prune-table"(action, config, run) {
    const store = (config.outbox === undefined ? undefined : outboxPorts(config, run).tableRetention) ?? noPort("outbox table retention port")
    const build = () => outboxTableRetentionPrune(guard(store, IO_PORT_SPECS.deliveryRetention, run), { olderThanMs: action.olderThanMs, ...(action.limit === undefined ? {} : { limit: action.limit }) })
    if (action.dryRun === true) return dryRunPrune("outbox-table", "outbox table retention port", build, { olderThanMs: action.olderThanMs }, action.maxBatches, run)
    return runPrune("outbox-table", build, action.maxBatches, run)
  },
}

const RESOURCE_TYPES: Readonly<Record<string, string>> = Object.freeze({ schema: "framework-schema", jobs: "job", workflows: "workflow", outbox: "outbox", temporal: "temporal-history", sequence: "sequence" })

function resourceId(action: AdminAction): string {
  const record = action as unknown as Record<string, unknown>
  return String(record.jobId ?? record.instanceId ?? record.messageId ?? (action.action.startsWith("schema.") ? "framework-schema" : `retention:${action.action}`))
}

/** What the audit record keeps of the request: the action's own fields, without the confirmation flag. */
function auditInput(action: AdminAction): Record<string, unknown> {
  const { confirm: _confirm, action: _action, ...rest } = action as unknown as Record<string, unknown>
  return rest
}

function definitionFor(action: AdminAction, config: OperationsConfig): OperationDefinition<AdminAction, AdminResult> {
  const name = action.action
  const key = adminOperationKey(name)
  const destructive = isDestructiveAdminAction(action)
  const resourceType = RESOURCE_TYPES[name.split(".")[0]!]!
  const authorization = { authorize: async ({ operation, input }: { operation: import("../operation/operationContext").AuthorizationOperationContext; input: AdminAction }) => config.authorize({ action: input, operation }) }
  const group = name.split(".")[0] as "schema" | "jobs" | "workflows" | "outbox" | "temporal" | "sequence"
  const runOf = (context: { readonly request?: RequestContext | undefined; readonly signal: AbortSignal; readonly deadline: ExecutionDeadline; readonly persistence: unknown; readonly services: { readonly clock: { now(): Date } } }, plan?: AtomicBatchCommand[]): Run => {
    if (context.request === undefined) throw new ConfigurationError("Admin action refused: it needs an operator request to attribute it. Fix: run the action through the operator transport with an authenticated request context.")
    const clock = context.services.clock
    return { request: context.request, io: { signal: context.signal, deadline: context.deadline }, binding: { clock, io: { signal: context.signal, deadline: context.deadline } }, deadline: context.deadline, now: () => clock.now(), persistence: destructive && plan === undefined ? context.persistence as PersistenceProvider : config.environment.persistence, ...(plan === undefined ? {} : { plan }) }
  }
  const perform = (input: AdminAction, context: Parameters<typeof runOf>[0]): Promise<AdminResult> => (handlers[name] as Handler<AdminActionName>)(input, config, runOf(context))
  const audit = {
    action: `admin.${name}`, resourceType, resolveResourceId: ({ input }: { input: AdminAction }) => resourceId(input),
    extractOldValue: ({ input }: { input: AdminAction }) => auditInput(input),
    extractNewValue: ({ result }: { result: AdminResult }) => result as unknown as Record<string, unknown>,
  }
  if (!destructive) {
    // A read is audited on a best-effort basis when the environment has an audit sink; it never blocks the read.
    return { key, kind: "read", exposure: "protected", authorization, audit: { ...audit, required: false, auditGuarantee: "best-effort" }, execute: ({ operation, input }) => perform(input, operation) }
  }
  return {
    key, kind: "mutation", idempotency: { mode: "forbidden" }, atomicity: { kind: "standard", mode: "required" }, authorization,
    // The transactional audit record is required: a provider without an audit sink refuses the action instead of running it unaudited.
    audit: { ...audit, auditGuarantee: "atomic" },
    execute: ({ operation, input }) => {
      // Ports that are not on this operation's transaction would write apart from the audit record: the batch fallback below is their only way.
      if (group !== "schema" && !config[group]!.joinsOperationTransaction) throw new ConfigurationError(unjoinedPortsMessage(group, name))
      return perform(input, operation)
    },
    // The schema migrator has no planned commands: on a provider without interactive transactions (D1) the apply runs when the batch
    // is prepared, and the batch then carries the audit record alone.
    ...(group === "schema" || (config[group]?.atomicBatch === true) ? {
      // A persistence provider without interactive transactions commits the planned commands and the audit record as one batch.
      atomicBatch: {
        commands: "semantic" as const,
        prepare: async ({ operation, input }: { operation: AtomicBatchPreparationContext<unknown>; input: AdminAction }) => {
          const commands: AtomicBatchCommand[] = []
          const context = { request: operation.request, signal: operation.signal, deadline: operation.deadline, persistence: config.environment.persistence, services: operation.services }
          const result = await (handlers[name] as Handler<AdminActionName>)(input, config, runOf(context, commands))
          return { commands, result }
        },
      },
    } : {}),
  }
}

function requirePorts(config: OperationsConfig, action: AdminAction): void {
  if (action.action === "schema.status" || action.action === "schema.apply") {
    if (config.schema === undefined) throw new ConfigurationError(`The operations config exposes no schema migrator; ${action.action} is unavailable. Fix: pass a schema migrator in the operations config.`)
    return
  }
  const group = action.action.split(".")[0] as "jobs" | "workflows" | "outbox" | "temporal" | "sequence"
  const binding = config[group]
  const noun = group.replace(/s$/, "")
  if (binding === undefined) throw new ConfigurationError(`The operations config exposes no ${noun} ports, so ${action.action} is unavailable. Fix: add the ${noun} ports to the operations config.`)
  // The environment's own persistence only shows which optional ports exist; the action binds to its operation's persistence.
  const probe = (): Record<string, unknown> => binding.bind(config.environment.persistence) as unknown as Record<string, unknown>
  const retention: Partial<Record<AdminActionName, readonly [string, string]>> = {
    "jobs.prune": ["retention", "job retention port"], "jobs.prune-progress": ["progressRetention", "job progress retention port"],
    "workflows.prune-signals": ["signalRetention", "workflow signal retention port"], "outbox.prune": ["retention", "outbox retention port"], "outbox.prune-table": ["tableRetention", "outbox table retention port"],
    "workflows.prune-instances": ["instanceRetention", "workflow instance retention port"], "temporal.prune": ["retention", "temporal retention port"], "sequence.prune": ["retention", "sequence retention port"],
  }
  if (action.action === "workflows.migrate") {
    const probed = probe()
    if (probed.registry === undefined) throw new ConfigurationError("The operations config exposes no workflow registry, so workflows.migrate is unavailable. Fix: add the workflow registry to the operations config.")
    if (binding.joinsOperationTransaction && typeof (probed.admin as { migrateVersion?: unknown }).migrateVersion !== "function") throw new ConfigurationError("The operations config exposes no workflow migration port, so workflows.migrate is unavailable. Fix: use workflow admin ports that implement migrateVersion.")
  }
  const needed = retention[action.action]
  // A planned prune reads and deletes through its planner, not through a retention port.
  const planned = !binding.joinsOperationTransaction && binding.atomicBatch === true && BATCH_PLANNERS[action.action] !== undefined
  if (needed !== undefined && !planned && probe()[needed[0]] === undefined) throw new ConfigurationError(`The operations config exposes no ${needed[1]}, so ${action.action} is unavailable. Fix: add the ${needed[1]} to the operations config.`)
  // A dry run is checked like the run it previews, so it reports the refusal a real run would meet.
  if (DESTRUCTIVE_ADMIN_ACTIONS.includes(action.action) && !binding.joinsOperationTransaction) {
    const planner = BATCH_PLANNERS[action.action]
    const planners = binding.atomicBatch === true && planner !== undefined ? (probe().batch as Record<string, unknown> | undefined) : undefined
    if (typeof planners?.[planner!] !== "function") throw new ConfigurationError(unjoinedPortsMessage(group, action.action, binding.atomicBatch === true))
  }
}

/** How often a planned action is planned again after a concurrent change, before the conflict is reported. */
export const MAX_BATCH_ATTEMPTS = 4

/** The conflict a provider reports when a conditional write of an atomic batch matched no row (the whole batch was rolled back). */
function isBatchMiss(error: unknown): boolean {
  if (!(error instanceof ConflictError)) return false
  const reason = (error.details as { reason?: unknown } | undefined)?.reason
  return reason === "mutation-assertion" || reason === "semantic-batch-miss"
}

/** The planner an action's change runs through when its ports plan atomic batches. An action without one cannot be made atomic on such ports. */
const BATCH_PLANNERS: Partial<Readonly<Record<AdminActionName, string>>> = Object.freeze({
  "jobs.retry": "requeue", "jobs.cancel": "cancel", "jobs.prune": "prune",
  "workflows.retry": "reopenCompensation", "workflows.migrate": "migrateVersion",
  "outbox.retry": "requeue", "outbox.prune": "prune",
})

function unjoinedPortsMessage(group: string, action: string, planning = false): string {
  const noun = group.replace(/s$/, "")
  if (planning) return `The ${noun} ports of this operations config plan no atomic batch for ${action}, so it could not commit atomically with its audit record; it is refused. Fix: bind the stores to the operation's persistence (see the adapter's operation binding), or run an action that has a planner.`
  return `The ${noun} ports of this operations config do not join the operation's transaction, so ${action} could not commit atomically with its audit record; it is refused. Fix: bind the stores to the operation's persistence (see the adapter's operation binding).`
}

/**
 * Creates the runner of an operations config. Every action runs as an operation (`xonava.admin.<action>`) under the operator the
 * config resolves for it, so the application's authorizer, strict mutation authority, the deadline and the audit record apply
 * exactly as they do to any other operation.
 */
export function createAdminRunner(config: OperationsConfig): AdminRunner {
  return Object.freeze({
    async run(input: unknown, options: AdminRunOptions = {}): Promise<AdminResult> {
      const action = parseAdminAction(input)
      requirePorts(config, action)
      const timeoutMs = options.timeoutMs ?? config.defaultTimeoutMs ?? DEFAULT_ADMIN_TIMEOUT_MS
      if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > MAX_ADMIN_TIMEOUT_MS) throw new ValidationError(`timeout must be an integer from 1 to ${MAX_ADMIN_TIMEOUT_MS} ms`)
      const services = config.environment.services
      const deadline = createExecutionDeadline(new Date(services.clock.now().getTime() + timeoutMs))
      const signal = options.signal ?? new AbortController().signal
      const key = adminOperationKey(action.action)
      const request = freezeRequestContext(await config.operator({
        action: action.action, operationKey: key, route: Object.freeze({ routeKey: key, operationKey: key, definitionVersion: 1 }),
        requestId: services.idGenerator(), correlationId: services.idGenerator(), signal, deadline: deadline.expiresAt.toISOString(),
      }), services.clock.now())
      const operation = createOperation(definitionFor(action, config))
      const runOne = (input: AdminAction): Promise<AdminResult> => operation.run({ operation: { ...config.environment, request, signal, deadline }, input })
      if (config[action.action.split(".")[0] as "jobs"]?.atomicBatch === true && isDestructiveAdminAction(action)) {
        // A planned change is a compare-and-set on the rows as they were read. When one moved before the batch committed, the batch
        // wrote nothing, audit record included, and the action is planned again from the rows' new state: it then reports that state
        // (usually not applied) exactly as a transaction that read it later would have. A planned prune is one atomic batch per run.
        for (let attempt = 1; ; attempt += 1) {
          try { return await runOne(action) } catch (error) {
            if (attempt >= MAX_BATCH_ATTEMPTS || !isBatchMiss(error)) throw error
          }
        }
      }
      // A prune is a sequence of one-batch operations, each with its own transaction and audit record (see pruneBatches.ts).
      return PRUNE_ADMIN_ACTIONS.has(action.action) && !isDryRun(action) ? runPruneInBatches({ action, runBatch: runOne, signal, deadline, now: () => services.clock.now() }) : runOne(action)
    },
  })
}
