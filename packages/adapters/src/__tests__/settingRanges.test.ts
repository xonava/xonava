import { readFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { getTableColumns } from "drizzle-orm"
import { pgTable, text } from "drizzle-orm/pg-core"
import { describe, expect, it } from "vitest"
import { allowAll, harness as adminHarness } from "../../../core/src/admin/__tests__/adminFixtures"
import { createAdminRunner, defineOperationsConfig } from "../../../core/src/admin"
import { createApprovalService } from "../../../core/src/approval/service"
import { createMemory } from "../../../core/src/approval/__tests__/memory"
import { createBulkCleanupJob } from "../../../core/src/bulk/cleanupJob"
import { createBulkExportJob } from "../../../core/src/bulk/exportJob"
import { createBulkImportJob } from "../../../core/src/bulk/importJob"
import { CacheService } from "../../../core/src/cache/cache"
import { createAbacBundleCache } from "../../../core/src/domain/abacBundleFactory"
import { validateAdminPage } from "../../../core/src/domain/adminPaging"
import { assertAuthorityProvenance } from "../../../core/src/domain/authority"
import { defineEntity } from "../../../core/src/entity/defineEntity"
import { assertEntitySettingDefaults } from "../../../core/src/entity/entitySettings"
import { resolveAuditValueLimits, validateAuditPrune } from "../../../core/src/events/durability/audit"
import { activateAuditChain, chainAuditRecords, createAuditKeyring, exportAuditChain, verifyAuditChain } from "../../../core/src/events/durability/auditChain"
import { validateInboxPrune, validateOutboxPrune, validateOutboxTablePrune } from "../../../core/src/events/durability/deliveryRetention"
import { consumeInboxMessage, deliverOutboxMessage } from "../../../core/src/events/durability/deliveryRunner"
import { validateIdempotencyPrune } from "../../../core/src/events/durability/idempotency"
import { validateOutboxList } from "../../../core/src/events/durability/outboxAdmin"
import { activateOutboxSealing } from "../../../core/src/events/durability/outboxSeal"
import { runDispatchLoop } from "../../../core/src/execution/dispatchLoop"
import { dispatchDueJobs } from "../../../core/src/execution/dispatcher"
import { validateJobList } from "../../../core/src/execution/jobAdmin"
import { validateJobProgressPrune, validateJobPrune } from "../../../core/src/execution/jobRetention"
import { collectQueueMetrics } from "../../../core/src/execution/queueMetrics"
import { createRetentionRunner } from "../../../core/src/execution/retentionRunner"
import { getNextRetryDelay } from "../../../core/src/execution/retryPolicy"
import { materializeDueSchedules, validateScheduleFailureBackoff } from "../../../core/src/execution/scheduleDispatcher"
import { createShutdownCoordinator } from "../../../core/src/execution/shutdown"
import { createBusinessRetentionPrunes, createGovernanceManagement } from "../../../core/src/governance"
import { createInMemoryLiveBus, createLiveHub } from "../../../core/src/live"
import { createLiveClient } from "../../../core/src/live-client/liveClient"
import { createMachineIdentity } from "../../../core/src/machine-identity"
import { human, requestFor, setup as machineIdentity } from "../../../core/src/machine-identity/__tests__/harness"
import { createInMemoryNotificationStore, createNotifications, defineNotification } from "../../../core/src/notifications"
import { assertRequiredApprovals } from "../../../core/src/operation/approvalDefinition"
import { validateExecutionBudget } from "../../../core/src/operation/executionBudget"
import { createOperationContext } from "../../../core/src/operation/operationContext"
import { resolveTransactionRetry } from "../../../core/src/operation/transactionRetry"
import { normalizeReadConsistency } from "../../../core/src/query/readConsistency"
import { DEFAULT_QUERY_BUDGET } from "../../../core/src/query/queryBudget"
import { createInMemoryQuotaStore } from "../../../core/src/quota/inMemoryStore"
import { validateQuotaPrune } from "../../../core/src/quota/retention"
import { defineReadModel, executeReadModel } from "../../../core/src/read-model"
import { validateBackoffPolicy } from "../../../core/src/resilience/backoff"
import { validateResiliencePolicy } from "../../../core/src/resilience/resilience"
import { sequenceRetentionCutoff, validateSequencePrune } from "../../../core/src/sequence/retention"
import { reconstructAsOf } from "../../../core/src/temporal"
import { validateTemporalPrune } from "../../../core/src/temporal/retention"
import { createWebhookReceiver, createWebhooks } from "../../../core/src/webhooks"
import { resolveWorkflowChildLimits, resolveWorkflowChildSettle } from "../../../core/src/workflow/childWorkflows"
import { validateWorkflowInstancePrune } from "../../../core/src/workflow/instanceRetention"
import { validateWorkflowSignalPrune } from "../../../core/src/workflow/signalRetention"
import { validateWorkflowList } from "../../../core/src/workflow/workflowAdmin"
import { dispatchWorkflows } from "../../../core/src/workflow/workflowDispatcher"
import { PersistenceError, Predicate, encodeExecutionScopeId } from "../../../core/src/domain"
import { bulkApp } from "../../../testing/integration/shared/bulk.js"
import { sqliteDriver } from "../bulk/__tests__/sqliteDriver"
import { InMemoryCacheAdapter } from "../cache/inMemoryCacheAdapter"
import { InMemoryRateLimitStore } from "../cache/inMemoryRateLimitStore"
import { KvCacheAdapter } from "../cache/kvCacheAdapter"
import { D1AtomicRecordBackend } from "../drizzle-d1/d1AtomicRecordBackend"
import { DrizzleD1IdempotencyStore } from "../drizzle-d1/drizzleIdempotencyStore"
import { createDrizzleJobStore as createD1JobStore } from "../drizzle-d1/drizzleJobStore"
import { createDrizzlePersistenceProvider as createD1Provider } from "../drizzle-d1/drizzlePersistenceProvider"
import { xonavaJobExecutions as xonavaD1JobExecutions, xonavaJobs as xonavaD1Jobs } from "../drizzle-d1/schema"
import { DrizzleMySqlIdempotencyStore } from "../drizzle-mysql/drizzleIdempotencyStore"
import { DrizzleMySqlJobStore } from "../drizzle-mysql/drizzleJobStore"
import { createDrizzleMySqlPersistenceProvider } from "../drizzle-mysql/drizzlePersistenceProvider"
import { DrizzlePgIdempotencyStore } from "../drizzle-pg/drizzleIdempotencyStore"
import { createDrizzleJobStore as createPgJobStore } from "../drizzle-pg/drizzleJobStore"
import { createDrizzlePgOutboxTableRetention } from "../drizzle-pg/drizzleOutboxSink"
import { createDrizzlePersistenceProvider as createPgProvider } from "../drizzle-pg/drizzlePersistenceProvider"
import { xonavaJobExecutions as xonavaPgJobExecutions, xonavaJobs as xonavaPgJobs } from "../drizzle-pg/schema"
import { createPgFullTextSearchPort } from "../drizzle-pg/fullTextSearch"
import { legacyScopeBatchSize } from "../drizzle-shared/legacyIdempotencyScopes"
import { resolvePagination } from "../drizzle-shared/pagination"
import { validateTransactionTimeout } from "../drizzle-shared/transactionOutcome"
import { runExplain } from "../explain/explain"
import { runExplainShapes } from "../explain/fromShapes"
import { createOverloadProtection } from "../http/overloadProtection"
import { validateNodeOptions } from "../http/nodeAdapter"
import { mutationOf, ordersWith, readOf } from "../http/__tests__/applicationFixture"
import { createNodeLiveEndpoint } from "../live-node"
import { createPostgresLiveBus } from "../live-postgres"
import { createD1SchemaMigrator } from "../migrate/d1"
import { createWorkerThreadPool, installShutdownSignals } from "../node"
import { createBulkRouteContracts } from "../openapi/bulkRoutes"
import { createQueryMonitor } from "../query-monitor/monitor"
import { withFileLock } from "../secrets/file/atomicWrite"
import { drainPendingInvalidations } from "../server/idempotencyFinalizer"
import { createScriptedDb } from "./support/scriptedDb"
import { createScriptedMySqlPool } from "./support/scriptedPool"

/**
 * Every range that docs/governance/settings.json states, tried on the code that checks it. A range that was copied wrongly, a
 * check that is missing and a new setting without a line below all fail here.
 */
interface Row { readonly setting: string; readonly min?: number; readonly max?: number }
/** Calls the real entry point with one value. Only a refusal matters: a TypeError of the empty objects below comes after the check. */
type Probe = (value: any) => unknown

const ROOT = resolve(import.meta.dirname, "../../../..")
const script = join(ROOT, "scripts/verification/settings.mjs")
const { readSettingFacts, resolvedSettings } = await import(script) as {
  readSettingFacts(root: string, skip: (file: string) => boolean): Promise<never>
  resolvedSettings(facts: never, table: never): { rows: Row[]; failures: string[] }
}
const table = JSON.parse(readFileSync(join(ROOT, "docs/governance/settings.json"), "utf8")) as never
const { rows } = resolvedSettings(await readSettingFacts(ROOT, (file) => /__tests__|\.test\./.test(file)), table)
const ranged = rows.filter((row) => row.min !== undefined || row.max !== undefined)

const none = {} as never
const aborted = AbortSignal.abort()
const keyring = { activeKeyId: "k1", key: async () => new Uint8Array(32) } as never
const clock = { now: () => new Date(0) }
const environment = { services: { clock } } as never
const bulkRules = { moduleKey: "items", import: {}, export: {} } as never
const bulk = (options: object) => bulkApp(sqliteDriver, options)
const outbox = { store: none, publisher: none, key: none, owner: "o", leaseMs: 1_000, signal: aborted }
const inbox = { store: none, inbox: none, envelope: none, consumer: none, handler: none, owner: "o", leaseMs: 1_000, signal: aborted }
const jobs = (extra: object) => dispatchDueJobs({
  store: { start: () => undefined, capabilities: { reserveStart: true } }, registry: none, workerId: "w", leaseDurationMs: 1_000, claimLimit: 1, requester: { scope: "system" }, signal: aborted, ...extra,
} as never)
const workflows = (extra: object) => dispatchWorkflows({ store: none, registry: none, workerId: "w", leaseDurationMs: 1_000, claimLimit: 1, signal: aborted, ...extra } as never)
const schedules = (extra: object) => materializeDueSchedules({ scheduleStore: none, jobStore: none, workerId: "w", ...extra })
const retention = (extra: object) => createRetentionRunner({ prunes: [{ name: "p", limit: 1, run: async () => ({ deleted: 0 }) }], ...extra })
const webhooks = (extra: object = {}) => createWebhooks({
  store: {}, jobs: {}, encryption: {}, transport: {}, events: [{ type: "a", project: () => ({}) }], environment, system: () => none, authorize: () => ({ allowed: false }), ...extra,
} as never)
const notifications = (extra: object = {}) => createNotifications({ definitions: [defineNotification({ type: "a", version: 1, payload: any, channels: { inbox: "on" } })], store: createInMemoryNotificationStore(), ...extra })
const receiver = (extra: object) => createWebhookReceiver({
  source: "s", verifier: { verify: () => null }, environment, identity: () => none, secrets: () => [], now: () => new Date(0), ...extra,
  operation: { key: "a.b", kind: "mutation", idempotency: { mode: "forbidden" }, atomicity: { kind: "standard", mode: "required" }, authorization: { authorize: async () => ({ allowed: false }) }, execute: async () => undefined },
  idempotency: Object.fromEntries(["acquire", "renew", "complete", "abandon", "markCommittedInTransaction"].map((name) => [name, async () => undefined])),
} as never)
const scope = { kind: "tenant", tenantId: "t1" } as const
const scopeId = encodeExecutionScopeId(scope)
const source = {
  sourceKey: "a", datasourceKey: "a", authority: { scope, scopeId }, mandatoryPredicate: Predicate.eq("tenantId", "t1"), readableFields: new Set(["id", "tenantId"]),
  filterableFields: new Set(["id"]), sortableFields: new Set(["id"]), aggregatableFields: new Set<string>(), consistency: "eventual" as const, maxStalenessMs: 100,
}
const readModel = defineReadModel({
  key: "rm", version: 1, sources: [source], joins: [], consistency: { kind: "eventual" }, partialFailurePolicy: "fail-whole-read", aggregatePermissions: [], budget: DEFAULT_QUERY_BUDGET, maxSourceRows: 100, maxOutputRows: 100,
})
const any = { parse: (value: unknown) => value, parseAsync: async (value: unknown) => value }
const entity = (extra: object) => defineEntity({
  moduleKey: "notes", entity: { name: "note", primaryKey: "id", tenantField: "tenantId", fields: { id: { type: "string" }, tenantId: { type: "string" } } }, cache: {}, routes: { create: false, update: false, delete: false },
  policy: { skipCapabilityCheck: true }, entityScope: { kind: "tenant" }, audit: false, validation: { createBody: any, updateBody: any }, listDefaults: { sortColumn: "id" }, sortableColumns: ["id"], ...extra,
} as never)
const orders = ordersWith()
const jobTables = (jobsTable: object, executionsTable: object) => ({ jobsTable, executionsTable, columnMap: { jobs: getTableColumns(jobsTable as never), executions: getTableColumns(executionsTable as never) } })
const requester = { scope: "system" } as never
const pgJobs = (extra: object = {}) => createPgJobStore(createScriptedDb("pg", () => []).db as never, { ...jobTables(xonavaPgJobs, xonavaPgJobExecutions), ...extra } as never)
const d1Jobs = (extra: object = {}) => createD1JobStore(createScriptedDb("sqlite", () => []).db as never, { ...jobTables(xonavaD1Jobs, xonavaD1JobExecutions), ...extra } as never)
const mysqlJobs = (extra: object = {}) => new DrizzleMySqlJobStore(createScriptedMySqlPool(() => []).pool as never, extra)
const notes = pgTable("notes", { id: text("id").primaryKey(), title: text("title") })
const search = (extra: object) => createPgFullTextSearchPort(none, { definition: { name: "note" }, table: notes, columnMap: { id: notes.id, title: notes.title } } as never, { portKey: "p", fields: ["title"], ...extra })
const Socket = class { close() { /* never opened */ } }
const D1_LIMIT = (name: string): Probe => (value) => createD1Provider({ db: {}, registry: {}, limits: { [name]: value } } as never)
/** A probe that hands the value over under the setting's own name. */
const named = (call: (extra: Record<string, unknown>) => unknown) => (setting: string): Probe => (value) => call({ [setting.slice(setting.lastIndexOf(".") + 1)]: value })
/** A setting that must stay within another one gets that one as wide as it goes. */
const wide = (call: (extra: Record<string, unknown>) => unknown, room: Record<string, unknown>) => named((extra) => call({ ...room, ...extra }))

type Maker = (setting: string) => Probe | Probe[]
/** By holder, or by the full name where one setting of a holder goes another way. */
const PROBES: Record<string, Maker> = {
  OperationsConfig: named((extra) => defineOperationsConfig({ environment: { persistence: {}, services: {} }, operator: () => none, authorize: allowAll, ...extra } as never)),
  AdminRunOptions: named((extra) => createAdminRunner(adminHarness().config).run({ action: "jobs.list" }, extra)),
  ListApprovalsInput: named((extra) => approvals().list(approvalEnvironment(), extra)),
  ApprovalServiceOptions: named((extra) => approvals(extra)),
  BulkCleanupJobOptions: named((extra) => createBulkCleanupJob({ definition: bulkRules, ...extra } as never)),
  BulkExportJobOptions: named((extra) => createBulkExportJob({ definition: bulkRules, ...extra } as never)),
  BulkImportJobOptions: named((extra) => createBulkImportJob({ definition: bulkRules, ...extra } as never)),
  BulkImportOptions: named((imports) => bulk({ imports })),
  BulkExportOptions: named((exports) => bulk({ exports })),
  BulkRuntime: named((stores) => bulk({ stores })),
  "createBulkPorts()": named((stores) => bulk({ stores })),
  CacheConfig: named((extra) => new CacheService({ adapter: new InMemoryCacheAdapter(), ...extra })),
  AbacBundleCacheOptions: named((extra) => createAbacBundleCache(extra)),
  AdminPageRequest: named((extra) => validateAdminPage(extra)),
  ListJobsArgs: named((extra) => validateJobList({ requester, ...extra } as never)),
  ListWorkflowsArgs: named((extra) => validateWorkflowList({ requester, ...extra } as never)),
  ListOutboxDeliveriesArgs: named((extra) => validateOutboxList({ requester, ...extra } as never)),
  AuthorityValidationOptions: named((extra: object) => { const { authority } = callerOf("a.b"); assertAuthorityProvenance(authority, scope, scopeId, new Date(authority.grant.issuedAt), extra) }),
  AuditValueLimits: named((extra) => resolveAuditValueLimits(extra, "Entity")),
  AuditPruneRequest: named((extra) => validateAuditPrune({ olderThanMs: 86_400_000, ...extra } as never)),
  AuditKeyringOptions: named((extra) => createAuditKeyring({ resolve: async () => none }, { activeKeyId: "k1", keys: { k1: none } }, extra)),
  AuditVerifyOptions: named((extra) => verifyAuditChain(none, keyring, extra)),
  "exportAuditChain()": named((extra) => exportAuditChain(none, keyring, extra).next()),
  "activateAuditChain()": named((extra) => activateAuditChain(none, keyring, extra)),
  AuditChainerOptions: named((extra) => chainAuditRecords(none, keyring, extra)),
  OutboxPruneRequest: named((extra) => validateOutboxPrune({ publishedTtlMs: 1, ...extra })),
  InboxPruneRequest: named((extra) => validateInboxPrune({ processedTtlMs: 604_800_000, ...extra } as never)),
  OutboxTablePruneRequest: named((extra) => validateOutboxTablePrune({ olderThanMs: 1, ...extra })),
  IdempotencyPruneRequest: named((extra) => validateIdempotencyPrune({ retention: { completedTtlMs: 1, abandonedTtlMs: 86_400_000 }, ...extra } as never)),
  "activateOutboxSealing()": named((extra) => activateOutboxSealing({ activation: async () => undefined, adoptRows: async () => 0, writeActivation: async () => undefined } as never, keyring, extra)),
  DispatcherConfig: named(jobs),
  WorkflowDispatchOptions: named(workflows),
  DispatchLoopOptions: named((extra) => runDispatchLoop({ tick: async () => ({ claimed: 0 }), pollIntervalMs: 1, signal: aborted, ...extra })),
  JobPruneRequest: named((extra) => validateJobPrune({ completedTtlMs: 365 * 86_400_000, ...extra } as never)),
  JobProgressPruneRequest: named((extra) => validateJobProgressPrune(extra)),
  CollectQueueMetricsArgs: named((extra) => collectQueueMetrics({ metrics: { record: () => undefined }, ...extra } as never)),
  "materializeDueSchedules()": named(schedules),
  // Checked when a schedule needs it, and reported with that schedule.
  "materializeDueSchedules().maxQueueAllOccurrences": () => async (maxQueueAllOccurrences) => {
    const claim = { scheduleId: "s", executionScope: { kind: "system" }, jobType: "j", misfirePolicy: { type: "queue_all" }, nextRunAt: new Date(0), cronExpression: "0 * * * *", timezone: "UTC", consecutiveFailures: 0, fence: { resource: "s" } }
    const scheduleStore = { claimDueSchedules: async () => [claim], advanceSchedule: async () => true, renewScheduleLease: async () => true, releaseSchedule: async () => true }
    const { errors } = await schedules({ scheduleStore, now: new Date(0), maxQueueAllOccurrences })
    expect(errors).toHaveLength(1)
    if (errors[0]!.startsWith("maxQueueAllOccurrences")) throw new RangeError(errors[0])
  },
  DeliverOutboxMessageArgs: named((extra) => deliverOutboxMessage({ ...outbox, ...extra } as never)),
  ConsumeInboxMessageArgs: named((extra) => consumeInboxMessage({ ...inbox, ...extra } as never)),
  RetentionRunnerOptions: named(retention),
  "RetryPolicy.maxDelayMs": named((extra) => getNextRetryDelay({ policy: { maxAttempts: 2, delayMs: 1, backoffMultiplier: 1, ...extra }, attempt: 1 })),
  "RetryPolicy.backoffMs": named((extra) => validateResiliencePolicy({ retry: { maxAttempts: 1, ...extra } }, { kind: "read" })),
  ScheduleFailureBackoff: wide((extra) => validateScheduleFailureBackoff(extra as never), { initialDelayMs: 1, maxDelayMs: Number.MAX_SAFE_INTEGER }),
  ShutdownOptions: named((extra) => createShutdownCoordinator(extra)),
  ShutdownSignalOptions: named((extra) => installShutdownSignals(createShutdownCoordinator(), { process: { on: () => undefined, off: () => undefined } as never, ...extra })),
  GovernanceManagementOptions: named((extra) => createGovernanceManagement({ authorize: () => true, provider: none, environment, ...extra } as never)),
  "createBusinessRetentionPrunes()": () => (value) => createBusinessRetentionPrunes({ entities: [] } as never, value),
  "listAccounts()": named((extra) => { const t = machineIdentity(); return t.identity.listAccounts(t.admin(), extra) }),
  "listKeys()": named(async (extra) => {
    const t = machineIdentity()
    const { account } = await t.issue(["entity:invoice:read"])
    return t.identity.listKeys(t.admin(), { accountId: account.id, ...extra })
  }),
  "pruneKeys()": named((extra) => machineIdentity().identity.pruneKeys({ olderThanMs: 1, ...extra })),
  MachineIdentityConfig: named((extra) => createMachineIdentity({ store: none, environment, authorize: () => true, scopes: { operations: [], entities: {} }, ...extra } as never)),
  "retentionPrune()": () => [(limit) => notifications().retentionPrune({ limit }), (limit) => webhooks().retentionPrune({ olderThanMs: 0, limit })],
  CreateNotificationsOptions: named(notifications),
  TransactionRetryConfig: named((extra) => resolveTransactionRetry({ maxAttempts: 2, on: ["deadlock"], ...extra }, "a.b")),
  TransactionRetryBackoff: wide((backoff) => resolveTransactionRetry({ maxAttempts: 2, on: ["deadlock"], backoff }, "a.b"), { initialMs: 0 }),
  InMemoryQuotaStoreOptions: named((extra) => createInMemoryQuotaStore(extra)),
  QuotaPruneRequest: named((extra) => validateQuotaPrune({ olderThanMs: 365 * 86_400_000, ...extra } as never)),
  ExecuteReadModelOptions: named((extra) => executeReadModel(readModel, [{ sourceKey: "a", execute: async () => ({ rows: [], consistency: "eventual" as const }) }], { now: () => 0, ...extra })),
  BackoffPolicy: wide((extra) => validateBackoffPolicy({ maxAttempts: 1, backoffMultiplier: 1, jitter: "none", ...extra } as never), { initialDelayMs: 0, maxDelayMs: 604_800_000 }),
  SequencePruneRequest: named((extra) => validateSequencePrune({ name: "n", beforePeriod: "2026", ...extra } as never)),
  "sequenceRetentionCutoff()": () => (keep) => sequenceRetentionCutoff({ name: "n", reset: "year", timeZone: "UTC", periodFormat: "iso" }, keep, new Date(0)),
  TemporalPruneRequest: named((extra) => validateTemporalPrune({ olderThanMs: 86_400_000, ...extra } as never)),
  "reconstructAsOf()": wide((extra) => reconstructAsOf(none, { scopeId, entityType: "e", entityId: "1" }, new Date(0), extra), { maxRevisions: Number.MAX_SAFE_INTEGER, pageSize: 1 }),
  CreateWebhookReceiverOptions: named(receiver),
  "WorkflowChildOptions.settleLimit": named((extra) => resolveWorkflowChildSettle(extra as never)),
  "WorkflowChildOptions.settleConcurrency": named((extra) => resolveWorkflowChildSettle(extra as never)),
  WorkflowChildOptions: named((extra) => resolveWorkflowChildLimits(extra as never)),
  WorkflowInstancePruneRequest: named((extra) => validateWorkflowInstancePrune({ olderThanMs: 86_400_000, ...extra } as never)),
  WorkflowSignalPruneRequest: named((extra) => validateWorkflowSignalPrune({ olderThanMs: 86_400_000, ...extra } as never)),
  InMemoryCacheAdapterOptions: named((extra) => new InMemoryCacheAdapter(extra)),
  InMemoryRateLimitStoreOptions: named((extra) => new InMemoryRateLimitStore(Date.now, extra)),
  KvCacheAdapterOptions: named((extra) => new KvCacheAdapter(none, extra)),
  D1AtomicRecordBackendConfig: named((extra) => new D1AtomicRecordBackend({ database: none, table: "records", encodeKey: String, ...extra })),
  FindPendingArgs: () => [pgJobs, d1Jobs, mysqlJobs].map((store): Probe => (limit) => store().findPending({ requester, limit })),
  DrizzleJobStoreConfig: () => [pgJobs, d1Jobs].map((store): Probe => (deadLetterSweepLimit) => store({ deadLetterSweepLimit })),
  DrizzleMySqlJobStoreOptions: named(mysqlJobs),
  DrizzlePersistenceProviderArgs: (setting) => D1_LIMIT(setting.slice(setting.lastIndexOf(".") + 1)),
  PgProviderArgs: named((limits) => createPgProvider({ db: {}, registry: {}, limits } as never)),
  DrizzleMySqlPersistenceProviderArgs: named((limits) => createDrizzleMySqlPersistenceProvider({ db: {}, registry: {}, limits } as never)),
  FullTextPortOptions: named(search),
  IdempotencyRequest: () => [DrizzlePgIdempotencyStore, DrizzleD1IdempotencyStore, DrizzleMySqlIdempotencyStore].map((store): Probe => (leaseDurationMs) => store.prototype.acquire.call(none, { leaseDurationMs } as never)),
  LegacyIdempotencyScopeOptions: () => legacyScopeBatchSize,
  OutboxTableRetentionOptions: named((extra) => createDrizzlePgOutboxTableRetention(none, pgTable("outbox", { id: text("id"), idempotencyScope: text("s"), createdAt: text("c") }), { delivery: none, ...extra })),
  OffsetPaginationPlan: () => (pageSize) => resolvePagination({ kind: "offset", page: 1, pageSize } as never, 100),
  ExplainInput: named((extra) => runExplain(extra as never)),
  ExplainShapesInput: named((extra) => runExplainShapes(extra as never)),
  ReadDeclaration: named((extra) => readOf(orders, extra)),
  MutationDeclaration: named((extra) => mutationOf(orders, extra)),
  OverloadProtectionOptions: named((extra) => createOverloadProtection({ maxInFlight: 1, ...extra })),
  NodeHttpAdapterOptions: named((extra) => validateNodeOptions({ origin: "http://localhost", ...extra })),
  NodeLiveOptions: named((extra) => createNodeLiveEndpoint({ hub: createLiveHub({ bus: createInMemoryLiveBus(), topics: [] }), path: "/live", origin: "https://api.example.com", allowedOrigins: ["https://api.example.com"], resolveContext: async () => none, ...extra } as never)),
  D1SchemaMigratorOptions: named((extra) => createD1SchemaMigrator({ database: none, ...extra })),
  "createBulkRouteContracts()": named((extra) => createBulkRouteContracts({ basePath: "/bulk", ...extra })),
  ResiliencePolicy: named((extra) => validateResiliencePolicy(extra, { kind: "read" })),
  QueryMonitorOptions: named((extra) => createQueryMonitor({ slowMs: 1, ...extra } as never)),
  WriteOptions: named((extra) => withFileLock(join(tmpdir(), `setting-ranges-${process.pid}-${Math.random()}`), extra, async () => undefined)),
  "drainPendingInvalidations()": named((extra) => drainPendingInvalidations({ port: { claimPendingInvalidations: async () => [] } as never, invalidate: async () => undefined, claimOwner: "o", leaseMs: 1, ...extra })),
  TransactionOptions: () => [
    validateTransactionTimeout,
    (timeoutMs) => createPgProvider({ db: {}, registry: {} } as never).runInTransaction(async () => undefined, { timeoutMs }),
    (timeoutMs) => createDrizzleMySqlPersistenceProvider({ db: {}, registry: {} } as never).runInTransaction(async () => undefined, { timeoutMs }),
  ],
  OperationApprovalConfig: () => (value) => assertRequiredApprovals(value, "Operation"),
  BoundedStaleDeclaration: named((extra) => normalizeReadConsistency({ class: "bounded-stale", ...extra })),
  CacheSettings: (setting) => [named((cache) => entity({ cache }))(setting), named((cache) => assertEntitySettingDefaults({ cache }))(setting)],
  EntityOffsetPaginationConfig: (setting) => [
    wide((pagination) => entity({ pagination: { strategy: "offset", ...pagination } }), setting.endsWith("maxPageSize") ? { pageSize: 1 } : {})(setting),
    named((pagination) => assertEntitySettingDefaults({ pagination }))(setting),
  ],
  EntityCursorPaginationConfig: wide((pagination) => entity({ pagination: { strategy: "cursor", uniqueFields: ["id"], ...pagination } }), { pageSize: 1 }),
  EntityQueryLimits: (setting) => [named((queryLimits) => entity({ queryLimits }))(setting), named((queryLimits) => assertEntitySettingDefaults({ queryLimits }))(setting)],
  IncludeBudget: (setting) => [named((includeLimits) => entity({ includeLimits }))(setting), named((includeLimits) => assertEntitySettingDefaults({ includeLimits }))(setting)],
  LiveClientOptions: named((extra) => createLiveClient({ url: "ws://localhost/live", WebSocket: Socket as never, ...extra })),
  LiveLimits: named((limits) => createLiveHub({ bus: createInMemoryLiveBus(), topics: [], limits } as never)),
  LiveTimings: named((timings) => createLiveHub({ bus: createInMemoryLiveBus(), topics: [], timings } as never)),
  ExecutionBudget: named((extra) => validateExecutionBudget(extra)),
  WebhookDeliveryPolicy: named((policy) => webhooks({ policy })),
  PostgresLiveBusOptions: wide((extra) => createPostgresLiveBus({ connect: none, ...extra } as never), { baseDelayMs: 10, maxDelayMs: 3_600_000 }),
  WorkerThreadPoolOptions: wide(async (extra) => {
    const pool = await createWorkerThreadPool({ module: new URL("../node/__tests__/fixtures/tasks.mjs", import.meta.url), size: 1, ...extra })
    await pool.terminate()
  }, { baseDelayMs: 10, maxDelayMs: 3_600_000 }),
}

function approvals(extra: object = {}) {
  return createApprovalService({ operations: [], authorize: () => true, resolveIdentity: () => null, ...extra } as never)
}
const callerOf = (operationKey: string) => { const actor = human("u"); return requestFor({ actor, subject: actor }, scope, operationKey) }
function approvalEnvironment() {
  return createOperationContext({ persistence: createMemory().persistence, runtimeCapabilities: { deferredExecution: false, cache: false }, request: callerOf("xonava.approvals.list") })
}

const holderOf = (setting: string): string => setting.slice(0, setting.indexOf("."))
const makerOf = (setting: string): Maker | undefined => PROBES[setting] ?? PROBES[holderOf(setting)]
/** These numbers may have a fraction: they multiply, or they are a time that only has to be positive. */
const FRACTIONS = new Set([
  "BackoffPolicy.backoffMultiplier", "TransactionRetryBackoff.multiplier", "DispatchLoopOptions.idleBackoffMultiplier", "RetryPolicy.maxDelayMs",
  "DispatcherConfig.unknownDefinitionMaxDeferralMs", "materializeDueSchedules().leaseDurationMs", "IdempotencyRequest.leaseDurationMs",
])

/** Why the entry point refused the value. A TypeError or a failed statement comes from an empty object above, after the check. */
async function refusal(probe: Probe, value: unknown): Promise<string | undefined> {
  try {
    await probe(value)
  } catch (error) {
    if (!(error instanceof TypeError) && !(error instanceof PersistenceError)) return `${(error as Error).name}: ${(error as Error).message}`
  }
  return undefined
}

describe("the ranges of docs/governance/settings.json", () => {
  it("are all tried, and nothing else is", () => {
    expect(ranged.length).toBeGreaterThan(200)
    expect(ranged.filter((row) => makerOf(row.setting) === undefined).map((row) => row.setting)).toEqual([])
    const used = new Set(ranged.map(({ setting }) => PROBES[setting] === undefined ? holderOf(setting) : setting))
    expect(Object.keys(PROBES).filter((name) => !used.has(name))).toEqual([])
  })

  it.each(ranged.filter((row) => makerOf(row.setting)).map((row) => [row.setting, row.min, row.max] as const))("%s takes %s to %s and nothing outside", async (setting, min, max) => {
    const made = makerOf(setting)!(setting)
    const outside: unknown[] = [Number.NaN, "x", ...(min === undefined ? [] : [min - 1]), ...(max === undefined ? [Number.POSITIVE_INFINITY] : [max + 1]), ...(FRACTIONS.has(setting) ? [] : [(min ?? max! - 1) + 0.5])]
    for (const probe of [made].flat()) {
      for (const value of [min, max ?? Number.MAX_SAFE_INTEGER]) if (value !== undefined) expect(await refusal(probe, value), `${value} is allowed`).toBeUndefined()
      for (const value of outside) expect(await refusal(probe, value), `${String(value)} is refused`).toEqual(expect.any(String))
    }
  })
})
