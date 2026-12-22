import { vi } from "vitest"
import { encodeExecutionScopeId, type ExecutionScope, type Principal, type RequestContext } from "../../domain"
import type { OutboxDeliveryRecord } from "../../events/durability/outboxStore"
import { requeueOutboxDelivery } from "../../events/durability/delivery"
import type { JobAdminPort, JobPage, ListJobsArgs, RequeueJobArgs } from "../../execution/jobAdmin"
import { REQUEUEABLE_JOB_STATUSES, validateJobList } from "../../execution/jobAdmin"
import type { JobRequester, JobTransitionResult, StoredJob } from "../../execution/types"
import { createOperationContext } from "../../operation/operationContext"
import type { InteractiveTransactionProvider, PersistenceProvider } from "../../persistence"
import { createAuthorizedExecutionPlan, createUnrestrictedMutationPlan } from "../../security"
import { retryWorkflowCompensation } from "../../workflow/workflowStateMachine"
import type { WorkflowInstance } from "../../workflow/types"
import { WORKFLOW_MIGRATABLE_STATUSES, assertIssuedWorkflowMigrationPlan, type WorkflowMigrationPlan } from "../../workflow/workflowMigration"
import type { WorkflowRegistry } from "../../workflow/workflowRegistry"
import { validateWorkflowList, type WorkflowAdminPort, type WorkflowPage } from "../../workflow/workflowAdmin"
import { validateOutboxList, type OutboxAdminPort, type OutboxDeliveryPage } from "../../events/durability/outboxAdmin"
import type { AuditRecord } from "../../events/durability/audit"
import { isDestructiveAdminAction, defineOperationsConfig, type AdminAuthorizer, type AdminPortsBinding, type OperationsConfig, type OperatorRequest } from ".."
import { createSemanticTestProvider } from "../../operation/__tests__/semanticBatchTestProvider"

export const T0 = new Date("2030-01-01T00:00:00.000Z")

export function principal(id = "operator-1", authenticatedAt = "2029-12-31T00:00:00.000Z"): Principal {
  return { id, kind: "human", authentication: { kind: "authenticated", method: "session", authenticatedAt } }
}

export function requestFor(operator: OperatorRequest, scope: ExecutionScope = { kind: "platform", platformKey: "default" }, issuedAt = "2029-12-31T00:00:00.000Z", actor = principal("operator-1", issuedAt)): RequestContext {
  const identity = { actor, subject: actor }
  const scopeId = encodeExecutionScopeId(scope)
  return {
    requestId: operator.requestId, correlationId: operator.correlationId, identity, scope, scopeId,
    authority: {
      identity, correlationId: operator.correlationId,
      grant: {
        grantId: "grant-1", source: { kind: "route", routeKey: operator.route.routeKey }, target: { scope, scopeId }, purpose: "operations", reason: "operator cli",
        issuedAt,
        policy: { policyKey: "test", policyVersion: 1, policyDigest: "test", evaluatedAt: issuedAt, authorizationModel: "snapshot" },
        delegationChain: [], impersonation: { kind: "none" },
      },
    },
    route: operator.route, signal: operator.signal, deadline: operator.deadline,
  }
}

const capabilities = {
  interactiveTransactions: true as const, atomicBatch: false, returningInsert: false, readSessions: false, jsonQueries: false, exactDecimal: false,
  persistentConnection: false, maxPageSize: 100, maxBindParams: 100, maxStatementBytes: 100_000,
}

export function transactionProvider(): InteractiveTransactionProvider {
  const provider: InteractiveTransactionProvider = {
    dialect: "test", capabilities, repository: (() => { throw new Error("unused") }) as unknown as PersistenceProvider["repository"],
    runInTransaction: async (work) => work(provider),
  }
  return provider
}

export const allowAll: AdminAuthorizer = ({ action, operation }) => {
  if (!isDestructiveAdminAction(action)) return { allowed: true }
  const request = operation.request!
  return { allowed: true, plan: createUnrestrictedMutationPlan({ identity: request.identity, scope: request.scope, writableFields: new Set() }) }
}

export function job(id: string, overrides: Partial<StoredJob> = {}): StoredJob {
  return {
    id, jobType: "email.send", jobVersion: 1, tenantId: null, executionScope: { kind: "platform", platformKey: "default" }, scope: "platform", payload: "{\"to\":\"a\"}",
    status: "pending", priority: 0, attemptsCompleted: 0, currentAttempt: 0, runAt: T0, nextAttemptAt: null, leaseOwner: null, leaseExpiresAt: null,
    claimToken: null, fence: null, idempotencyKey: null, fingerprint: "f", correlationId: null, lastError: null, resultPayload: null, metadata: null,
    partitionKey: null, createdAt: T0, startedAt: null, completedAt: null, ...overrides,
  }
}

const sameScope = (requester: JobRequester, stored: StoredJob): boolean => requester.scope === stored.scope && (requester.scope !== "tenant" || requester.tenantId === stored.tenantId)

export function memoryJobs(seed: StoredJob[] = []) {
  const jobs = new Map(seed.map((entry) => [entry.id, entry]))
  const store = {
    getById: vi.fn(async ({ id, requester }: { id: string; requester: JobRequester }) => { const found = jobs.get(id); return found && sameScope(requester, found) ? found : null }),
    cancel: vi.fn(async ({ jobId, requester }: { jobId: string; requester: JobRequester; reason?: string }): Promise<JobTransitionResult> => {
      const found = jobs.get(jobId)
      if (!found || !sameScope(requester, found) || ["succeeded", "failed", "cancelled", "dead_letter"].includes(found.status)) return { applied: false, reason: "INVALID_STATE" }
      jobs.set(jobId, { ...found, status: "cancelled", leaseOwner: null, claimToken: null, leaseExpiresAt: null, fence: null })
      return { applied: true }
    }),
  }
  const admin: JobAdminPort = {
    list: vi.fn(async (args: ListJobsArgs): Promise<JobPage> => {
      const page = validateJobList(args)
      const rows = [...jobs.values()].filter((entry) => sameScope(args.requester, entry) && (page.status === undefined || entry.status === page.status) && (page.jobType === undefined || entry.jobType === page.jobType))
        .sort((a, b) => (a.id < b.id ? 1 : -1)).filter((entry) => page.cursor === undefined || entry.id < page.cursor)
      const items = rows.slice(0, page.limit)
      return { jobs: items, nextCursor: rows.length > page.limit ? items[items.length - 1]!.id : null }
    }),
    requeue: vi.fn(async (args: RequeueJobArgs): Promise<JobTransitionResult> => {
      const found = jobs.get(args.jobId)
      if (!found || !sameScope(args.requester, found) || !REQUEUEABLE_JOB_STATUSES.includes(found.status)) return { applied: false, reason: "INVALID_STATE" }
      jobs.set(args.jobId, { ...found, status: "pending", currentAttempt: 0, attemptsCompleted: 0, completedAt: null, leaseOwner: null, claimToken: null, leaseExpiresAt: null })
      return { applied: true }
    }),
  }
  const retention = { prune: vi.fn(async () => ({ deleted: 0 })), countPrunable: vi.fn(async (request: { cap: number }) => ({ count: Math.min(7, request.cap), capped: request.cap <= 7 })) }
  const progressRetention = { prune: vi.fn(async () => ({ deleted: 0 })), countPrunable: vi.fn(async (request: { cap: number }) => ({ count: Math.min(7, request.cap), capped: request.cap <= 7 })) }
  return { jobs, store, admin, retention, progressRetention }
}

export function workflow(id: string, overrides: Partial<WorkflowInstance> = {}): WorkflowInstance {
  return {
    id, workflowType: "order", workflowVersion: 1, executionScope: { kind: "tenant", tenantId: "t1" }, status: "waiting", currentStep: "pay", variables: { amount: 1 },
    stepAttempt: 0, compensationStack: [], waitingSignal: null, wakeAt: null, outcome: null, revision: 1, leaseOwner: null, claimToken: null, leaseExpiresAt: null,
    createdAt: T0, updatedAt: T0, ...overrides,
  }
}

export function memoryWorkflows(seed: WorkflowInstance[] = []) {
  const instances = new Map(seed.map((entry) => [entry.id, entry]))
  const store = {
    get: vi.fn(async (id: string) => instances.get(id) ?? null),
    cancel: vi.fn(async (id: string) => { const found = instances.get(id); if (!found || ["succeeded", "failed", "cancelled", "compensation_failed", "compensating"].includes(found.status)) return false; instances.set(id, { ...found, status: "cancelled", outcome: "cancelled", revision: found.revision + 1 }); return true }),
  }
  const admin: WorkflowAdminPort = {
    list: vi.fn(async (args): Promise<WorkflowPage> => {
      const page = validateWorkflowList(args)
      const rows = [...instances.values()].sort((a, b) => (a.id < b.id ? -1 : 1)).filter((entry) => (page.status === undefined || entry.status === page.status) && (page.workflowType === undefined || entry.workflowType === page.workflowType) && (page.workflowVersion === undefined || entry.workflowVersion === page.workflowVersion) && (page.scope === undefined || (entry.executionScope.kind === page.scope.kind && (entry.executionScope as unknown as Record<string, string>)[page.scope.field] === page.scope.value)) && (page.cursor === undefined || entry.id > page.cursor))
      const items = rows.slice(0, page.limit)
      return { instances: items, nextCursor: rows.length > page.limit ? items[items.length - 1]!.id : null }
    }),
    reopenCompensation: vi.fn(async (id: string, now = T0) => { const found = instances.get(id); if (!found || found.status !== "compensation_failed") return false; instances.set(id, retryWorkflowCompensation(found, now)); return true }),
    // The compare-and-set every store runs: the revision, version and type read, a migratable status, and no live lease.
    migrateVersion: vi.fn(async (plan: WorkflowMigrationPlan, now = T0) => {
      assertIssuedWorkflowMigrationPlan(plan)
      const found = instances.get(plan.instanceId)
      if (!found || found.revision !== plan.expectedRevision || found.workflowVersion !== plan.fromVersion || found.workflowType !== plan.workflowType || !WORKFLOW_MIGRATABLE_STATUSES.includes(found.status)) return false
      if (found.leaseExpiresAt !== null && found.leaseExpiresAt.getTime() > now.getTime()) return false
      instances.set(plan.instanceId, { ...found, workflowVersion: plan.toVersion, variables: plan.variables, revision: found.revision + 1, leaseOwner: null, claimToken: null, leaseExpiresAt: null, updatedAt: now })
      return true
    }),
  }
  const signalRetention = { prune: vi.fn(async () => ({ deleted: 0 })), countPrunable: vi.fn(async (request: { cap: number }) => ({ count: Math.min(7, request.cap), capped: request.cap <= 7 })) }
  const instanceRetention = { pruneInstances: vi.fn(async (_request: { olderThanMs: number; limit?: number }) => ({ deleted: 0 })), countPrunableInstances: vi.fn(async (request: { cap: number }) => ({ count: Math.min(7, request.cap), capped: request.cap <= 7 })) }
  return { instances, store, admin, signalRetention, instanceRetention }
}

export const MONTHLY_SEQUENCE = { name: "invoice", reset: "month", timeZone: "UTC", periodFormat: "iso" } as const

export function memoryTemporal() { return { retention: { prune: vi.fn(async (_request: { olderThanMs: number; limit?: number }) => ({ deleted: 0 })), countPrunable: vi.fn(async (request: { cap: number }) => ({ count: Math.min(7, request.cap), capped: request.cap <= 7 })) } } }
export function memorySequence() {
  return { retention: { prune: vi.fn(async (_request: { name: string; beforePeriod: string; limit?: number }) => ({ deleted: 0 })), countPrunable: vi.fn(async (request: { cap: number }) => ({ count: Math.min(7, request.cap), capped: request.cap <= 7 })) }, definitions: [MONTHLY_SEQUENCE, { name: "forever", reset: "never", timeZone: "UTC" }] as never }
}

export function delivery(messageId: string, scope: ExecutionScope, overrides: Partial<OutboxDeliveryRecord> = {}): OutboxDeliveryRecord {
  const scopeId = encodeExecutionScopeId(scope)
  return {
    envelope: { messageId, eventType: "order.placed", payloadVersion: 1, occurredAt: T0.toISOString(), payload: { n: 1 } } as unknown as OutboxDeliveryRecord["envelope"],
    scopeId, idempotencyKey: `key-${messageId}`, state: "dead_lettered", attempt: 5, claim: null, lastFailure: { code: "PUBLISH_FAILED", occurredAt: T0.toISOString() }, ...overrides,
  }
}

export function memoryOutbox(seed: OutboxDeliveryRecord[] = []) {
  const records = new Map(seed.map((entry) => [`${entry.scopeId}|${entry.envelope.messageId}`, entry]))
  const store = { get: vi.fn(async (key: { messageId: string; scopeId: string }) => records.get(`${key.scopeId}|${key.messageId}`) ?? null) }
  const admin: OutboxAdminPort = {
    list: vi.fn(async (args): Promise<OutboxDeliveryPage> => {
      const page = validateOutboxList(args)
      const rows = [...records.entries()].sort(([a], [b]) => (a < b ? -1 : 1)).filter(([key, entry]) => (page.state === undefined || entry.state === page.state) && (page.scopeId === undefined || entry.scopeId === page.scopeId) && (page.cursor === undefined || key > page.cursor))
      const items = rows.slice(0, page.limit)
      return { records: items.map(([, entry]) => entry), nextCursor: rows.length > page.limit ? items[items.length - 1]![0] : null }
    }),
    requeue: vi.fn(async (key) => { const id = `${key.scopeId}|${key.messageId}`; const found = records.get(id); if (!found) throw new Error("missing"); const next = requeueOutboxDelivery(found); records.set(id, next); return next }),
  }
  const retention = { prune: vi.fn(async () => ({ deleted: 0 })), countPrunable: vi.fn(async (request: { cap: number }) => ({ count: Math.min(7, request.cap), capped: request.cap <= 7 })) }
  const tableRetention = { prune: vi.fn(async () => ({ deleted: 0, undelivered: 0 })) }
  return { records, store, admin, retention, tableRetention }
}

/** In-memory ports as a binding: they ignore the persistence they are bound to, so `joins` is whatever the test declares. */
export function bound<T extends object>(ports: T, joins = true): AdminPortsBinding<T> {
  return { joinsOperationTransaction: joins, bind: () => ports }
}
export const portsOf = <T extends object>(binding: AdminPortsBinding<T> | undefined): T => binding!.bind(undefined as never)
/** A binding with some of its ports replaced. */
export const patched = <T extends object>(binding: AdminPortsBinding<T> | undefined, patch: Record<string, unknown>, joins = binding?.joinsOperationTransaction ?? true): AdminPortsBinding<T> => bound({ ...portsOf(binding), ...patch } as T, joins)

export interface Harness {
  readonly config: Readonly<OperationsConfig>
  readonly audits: AuditRecord[]
  readonly jobs: ReturnType<typeof memoryJobs>
  readonly workflows: ReturnType<typeof memoryWorkflows>
  readonly outbox: ReturnType<typeof memoryOutbox>
  readonly temporal: ReturnType<typeof memoryTemporal>
  readonly sequence: ReturnType<typeof memorySequence>
  readonly operators: OperatorRequest[]
  /** The persistence the environment runs on (the semantic provider records its batches in `received`). */
  readonly persistence: PersistenceProvider
}

export function harness(options: { scope?: ExecutionScope; authorize?: AdminAuthorizer; semantic?: boolean; auditSink?: boolean; jobSeed?: StoredJob[]; workflowSeed?: WorkflowInstance[]; outboxSeed?: OutboxDeliveryRecord[]; actor?: Principal; registry?: WorkflowRegistry } = {}): Harness {
  const audits: AuditRecord[] = []
  const operators: OperatorRequest[] = []
  const jobs = memoryJobs(options.jobSeed)
  const workflows = memoryWorkflows(options.workflowSeed)
  const outbox = memoryOutbox(options.outboxSeed)
  const temporal = memoryTemporal()
  const sequence = memorySequence()
  const persistence = options.semantic === true ? createSemanticTestProvider() : transactionProvider()
  const environment = createOperationContext({
    persistence: persistence as PersistenceProvider, runtimeCapabilities: { deferredExecution: false, cache: false },
    clock: { now: () => T0 }, idGenerator: (() => { let n = 0; return () => `id-${++n}` })(),
    ...(options.auditSink === false ? {} : { auditSinkFactory: { create: () => ({ write: async (record: AuditRecord) => { audits.push(record) } }) } }),
  })
  const config = defineOperationsConfig({
    environment, operator: (request) => { operators.push(request); return requestFor(request, options.scope, undefined, options.actor) }, authorize: options.authorize ?? allowAll,
    jobs: bound({ store: jobs.store, admin: jobs.admin, retention: jobs.retention, progressRetention: jobs.progressRetention }),
    workflows: bound({ store: workflows.store, admin: workflows.admin, signalRetention: workflows.signalRetention, instanceRetention: workflows.instanceRetention, ...(options.registry === undefined ? {} : { registry: options.registry }) }),
    outbox: bound({ store: outbox.store, admin: outbox.admin, retention: outbox.retention, tableRetention: outbox.tableRetention }),
    temporal: bound(temporal), sequence: bound(sequence),
  })
  return { config, audits, jobs, workflows, outbox, temporal, sequence, operators, persistence: persistence as PersistenceProvider }
}

export { createAuthorizedExecutionPlan }
