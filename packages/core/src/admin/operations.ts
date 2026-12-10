import { ConfigurationError, ConflictError, ForbiddenError, NotFoundError, ValidationError, executionScopesEqual, type ExecutionScope, type RequestContext } from "../domain"
import { freezeRequestContext } from "../domain/requestContext"
import { validateAdminPage } from "../domain/adminPaging"
import { jobProgressRetentionPrune, jobRetentionPrune, outboxRetentionPrune, outboxTableRetentionPrune, workflowSignalRetentionPrune } from "../execution/retentionPrunes"
import { DEFAULT_RETENTION_MAX_BATCHES, createRetentionRunner, type RetentionPrune } from "../execution/retentionRunner"
import type { JobRequester } from "../execution/types"
import { createOperation } from "../operation/createOperation"
import { createExecutionDeadline, type ExecutionDeadline, type IoContext } from "../operation/deadline"
import { guardIo, type IoGuardBinding } from "../operation/ioGuard"
import { IO_PORT_SPECS } from "../operation/ioPorts"
import type { OperationDefinition } from "../operation/operationDefinition"
import type { PersistenceProvider } from "../persistence"
import { DEFAULT_ADMIN_TIMEOUT_MS, MAX_ADMIN_TIMEOUT_MS, checkJobPorts, checkOutboxPorts, checkWorkflowPorts, type AdminJobPorts, type AdminOutboxPorts, type AdminWorkflowPorts, type OperationsConfig } from "./config"
import type { AdminAction, AdminActionName, AdminChangeResult, AdminJobScope, AdminPage, AdminPruneResult, AdminResult, JobView, OutboxView, WorkflowView } from "./types"
import { DESTRUCTIVE_ADMIN_ACTIONS, isDestructiveAdminAction, parseAdminAction } from "./validate"
import { PRUNE_ADMIN_ACTIONS, runPruneInBatches } from "./pruneBatches"
import { jobView, outboxView, workflowView } from "./views"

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
  try { prune = build() } catch (error) { return pruneBuildFailure(error) }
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

function leaseLive(job: { readonly leaseOwner: string | null; readonly leaseExpiresAt: Date | null }, now: Date): boolean {
  return job.leaseOwner !== null && job.leaseExpiresAt !== null && job.leaseExpiresAt.getTime() > now.getTime()
}

function noPorts(group: string): never { throw new ConfigurationError(`The operations config exposes no ${group} ports`) }
function noPort(name: string): never { throw new ConfigurationError(`The operations config exposes no ${name}`) }

type Handler<K extends AdminActionName> = (action: Extract<AdminAction, { action: K }>, config: OperationsConfig, run: Run) => Promise<AdminResult>
type Handlers = { readonly [K in AdminActionName]: Handler<K> }

function jobPorts(config: OperationsConfig, run: Run): AdminJobPorts { return checkJobPorts((config.jobs ?? noPorts("job")).bind(run.persistence)) }
function workflowPorts(config: OperationsConfig, run: Run): AdminWorkflowPorts { return checkWorkflowPorts((config.workflows ?? noPorts("workflow")).bind(run.persistence)) }
function outboxPorts(config: OperationsConfig, run: Run): AdminOutboxPorts { return checkOutboxPorts((config.outbox ?? noPorts("outbox")).bind(run.persistence)) }

const handlers: Handlers = {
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
    const outcome = await guard(ports.admin, IO_PORT_SPECS.jobAdmin, run).requeue({ jobId: action.jobId, requester })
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
    const outcome = await store.cancel({ jobId: action.jobId, requester, ...(action.reason === undefined ? {} : { reason: action.reason }) })
    return outcome.applied ? { applied: true } : { applied: false, reason: outcome.reason ?? "INVALID_STATE", status: job.status }
  },
  async "jobs.prune"(action, config, run) {
    const store = (config.jobs === undefined ? undefined : jobPorts(config, run).retention) ?? noPort("job retention port")
    return runPrune("jobs", () => jobRetentionPrune(guard(store, IO_PORT_SPECS.jobRetention, run), { completedTtlMs: action.olderThanMs, ...(action.limit === undefined ? {} : { limit: action.limit }) }), action.maxBatches, run)
  },
  async "jobs.prune-progress"(action, config, run) {
    const store = (config.jobs === undefined ? undefined : jobPorts(config, run).progressRetention) ?? noPort("job progress retention port")
    return runPrune("job-progress", () => jobProgressRetentionPrune(guard(store, IO_PORT_SPECS.jobRetention, run), action.limit === undefined ? {} : { limit: action.limit }), action.maxBatches, run)
  },
  async "workflows.list"(action, config, run) {
    const ports = workflowPorts(config, run)
    const own = run.request.scope
    if (own.kind === "tenant" && action.scope !== undefined && !executionScopesEqual(own, action.scope)) throw new ForbiddenError("A tenant operator may list its own tenant's workflows only")
    const scope = own.kind === "tenant" ? own : action.scope
    const page = validateAdminPage(action)
    const result = await guard(ports.admin, IO_PORT_SPECS.workflowAdmin, run).list({
      limit: page.limit, ...(action.status === undefined ? {} : { status: action.status }), ...(action.workflowType === undefined ? {} : { workflowType: action.workflowType }),
      ...(scope === undefined ? {} : { scope }), ...(page.cursor === undefined ? {} : { cursor: page.cursor }),
    })
    return { rows: result.instances.map((instance) => workflowView(instance, { includeVariables: action.includeVariables === true })), pageInfo: { nextCursor: result.nextCursor, limit: page.limit } } satisfies AdminPage<WorkflowView>
  },
  async "workflows.get"(action, config, run) {
    const ports = workflowPorts(config, run)
    const instance = await guard(ports.store, IO_PORT_SPECS.workflowStore, run).get(action.instanceId)
    if (instance === null || !inReach(run.request, instance.executionScope)) throw new NotFoundError("Workflow not found")
    return workflowView(instance, { includeVariables: action.includeVariables === true })
  },
  async "workflows.retry"(action, config, run) {
    const ports = workflowPorts(config, run)
    const instance = await guard(ports.store, IO_PORT_SPECS.workflowStore, run).get(action.instanceId)
    if (instance === null || !inReach(run.request, instance.executionScope)) throw new NotFoundError("Workflow not found")
    // Compare-and-set on the status and the revision the store read: a worker that claimed or changed it meanwhile wins.
    const applied = await guard(ports.admin, IO_PORT_SPECS.workflowAdmin, run).reopenCompensation(action.instanceId, run.now())
    return applied ? { applied: true } : { applied: false, reason: "INVALID_STATE", status: instance.status }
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
    return runPrune("workflow-signals", () => workflowSignalRetentionPrune(guard(store, IO_PORT_SPECS.workflowSignalRetention, run), { olderThanMs: action.olderThanMs, ...(action.limit === undefined ? {} : { limit: action.limit }) }), action.maxBatches, run)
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
    const store = (config.outbox === undefined ? undefined : outboxPorts(config, run).retention) ?? noPort("outbox retention port")
    return runPrune("outbox", () => outboxRetentionPrune(guard(store, IO_PORT_SPECS.deliveryRetention, run), { publishedTtlMs: action.publishedTtlMs, ...(action.limit === undefined ? {} : { limit: action.limit }) }), action.maxBatches, run)
  },
  async "outbox.prune-table"(action, config, run) {
    const store = (config.outbox === undefined ? undefined : outboxPorts(config, run).tableRetention) ?? noPort("outbox table retention port")
    return runPrune("outbox-table", () => outboxTableRetentionPrune(guard(store, IO_PORT_SPECS.deliveryRetention, run), { olderThanMs: action.olderThanMs, ...(action.limit === undefined ? {} : { limit: action.limit }) }), action.maxBatches, run)
  },
}

const RESOURCE_TYPES: Readonly<Record<string, string>> = Object.freeze({ jobs: "job", workflows: "workflow", outbox: "outbox" })

function resourceId(action: AdminAction): string {
  const record = action as unknown as Record<string, unknown>
  return String(record.jobId ?? record.instanceId ?? record.messageId ?? `retention:${action.action}`)
}

/** What the audit record keeps of the request: the action's own fields, without the confirmation flag. */
function auditInput(action: AdminAction): Record<string, unknown> {
  const { confirm: _confirm, action: _action, ...rest } = action as unknown as Record<string, unknown>
  return rest
}

function definitionFor(name: AdminActionName, config: OperationsConfig): OperationDefinition<AdminAction, AdminResult> {
  const key = adminOperationKey(name)
  const destructive = DESTRUCTIVE_ADMIN_ACTIONS.includes(name)
  const resourceType = RESOURCE_TYPES[name.split(".")[0]!]!
  const authorization = { authorize: async ({ operation, input }: { operation: import("../operation/operationContext").AuthorizationOperationContext; input: AdminAction }) => config.authorize({ action: input, operation }) }
  const runOf = (context: { readonly request?: RequestContext | undefined; readonly signal: AbortSignal; readonly deadline: ExecutionDeadline; readonly persistence: unknown; readonly services: { readonly clock: { now(): Date } } }): Run => {
    if (context.request === undefined) throw new ConfigurationError("An admin action runs only under an operator request")
    const clock = context.services.clock
    return { request: context.request, io: { signal: context.signal, deadline: context.deadline }, binding: { clock, io: { signal: context.signal, deadline: context.deadline } }, deadline: context.deadline, now: () => clock.now(), persistence: destructive ? context.persistence as PersistenceProvider : config.environment.persistence }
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
    execute: ({ operation, input }) => perform(input, operation)
  }
}

function requirePorts(config: OperationsConfig, action: AdminAction): void {
  const group = action.action.split(".")[0] as "jobs" | "workflows" | "outbox"
  const binding = config[group]
  const noun = group.replace(/s$/, "")
  if (binding === undefined) throw new ConfigurationError(`The operations config exposes no ${noun} ports; ${action.action} is unavailable`)
  // The environment's own persistence only shows which optional ports exist; the action binds to its operation's persistence.
  const probe = (): Record<string, unknown> => binding.bind(config.environment.persistence) as unknown as Record<string, unknown>
  const retention: Partial<Record<AdminActionName, readonly [string, string]>> = {
    "jobs.prune": ["retention", "job retention port"], "jobs.prune-progress": ["progressRetention", "job progress retention port"],
    "workflows.prune-signals": ["signalRetention", "workflow signal retention port"], "outbox.prune": ["retention", "outbox retention port"], "outbox.prune-table": ["tableRetention", "outbox table retention port"],
  }
  const needed = retention[action.action]
  if (needed !== undefined && probe()[needed[0]] === undefined) throw new ConfigurationError(`The operations config exposes no ${needed[1]}; ${action.action} is unavailable`)
  if (isDestructiveAdminAction(action) && !binding.joinsOperationTransaction) {
    throw new ConfigurationError(`The ${noun} ports of this operations config do not join the operation's transaction, so ${action.action} could not commit atomically with its audit record; it is refused. Bind the stores to the operation's persistence (see the adapter's operation binding).`)
  }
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
      const operation = createOperation(definitionFor(action.action, config))
      const runOne = (input: AdminAction): Promise<AdminResult> => operation.run({ operation: { ...config.environment, request, signal, deadline }, input })
      // A prune is a sequence of one-batch operations, each with its own transaction and audit record (see pruneBatches.ts).
      return PRUNE_ADMIN_ACTIONS.has(action.action) ? runPruneInBatches({ action, runBatch: runOne, signal, deadline, now: () => services.clock.now() }) : runOne(action)
    },
  })
}
