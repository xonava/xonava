import { ConfigurationError } from "../domain/errors"
import type { CompiledRouteBindingRef } from "../domain/routeExposure"
import type { RequestContext } from "../domain/requestContext"
import type { OutboxRetentionPort, OutboxTableRetentionPort } from "../events/durability/deliveryRetention"
import type { OutboxAdminPort } from "../events/durability/outboxAdmin"
import type { OutboxDeliveryKey, OutboxStore } from "../events/durability/outboxStore"
import type { JobAdminPort } from "../execution/jobAdmin"
import type { JobProgressRetentionPort, JobRetentionPort } from "../execution/jobRetention"
import type { IoArgs, JobRequester, JobStore, JobTransitionResult, StoredJob } from "../execution/types"
import type { AtomicBatchCommand } from "../persistence/atomicBatchCommands"
import type { PersistenceProvider } from "../persistence/provider"
import type { AuthorizationDecision } from "../operation/operationDefinition"
import type { AuthorizationOperationContext } from "../operation/operationContext"
import type { OperationEnvironment } from "../operation/operationRunContext"
import type { WorkflowSignalRetentionPort } from "../workflow/signalRetention"
import type { WorkflowInstanceRetentionPort } from "../workflow/instanceRetention"
import type { TemporalRetentionPort } from "../temporal/retention"
import type { SequenceRetentionPort } from "../sequence/retention"
import type { SequenceDefinition } from "../sequence/types"
import type { WorkflowInstance } from "../workflow/types"
import type { WorkflowStore } from "../workflow/store"
import type { WorkflowAdminPort } from "../workflow/workflowAdmin"
import type { WorkflowMigrationPlan } from "../workflow/workflowMigration"
import type { WorkflowRegistry } from "../workflow/workflowRegistry"
import type { IoContext } from "../operation/deadline"
import type { PruneCount } from "../operation/pruneCount"
import type { IoSpec } from "../operation/ioGuard"
import type { AdminAction, SchemaApplyResult, SchemaRequest, SchemaStatusView } from "./types"

/**
 * How an application gives the operator tool its ports. A port is bound once per action, to the persistence the action's
 * operation runs on: an adapter's `bind` builds its stores over that operation's own transaction, so a store write and the
 * audit record of the action commit or roll back together. `joinsOperationTransaction` states that the bound stores really use the
 * operation's transaction; the runner refuses every action that changes data through a binding that does not (it never runs an
 * action unaudited or half-audited). Reads work with any binding. `bind` must be cheap and free of side effects: it also runs once,
 * against the environment's own persistence, to see which ports exist.
 */
export interface AdminPortsBinding<T> {
  readonly joinsOperationTransaction: boolean
  /**
   * True when the ports carry `batch` planners, so an action that changes data can run as one semantic atomic batch together
   * with its audit record on a persistence provider without interactive transactions (D1). The runner uses the planners only
   * there; a binding that neither joins the transaction nor plans its writes serves reads and refuses every change.
   */
  readonly atomicBatch?: boolean
  bind(persistence: PersistenceProvider): T
}

/**
 * What one planned change contributes to the operation's atomic batch: the semantic commands to run, in order, and the result the
 * action reports when the batch commits. A change that does not apply (a job in the wrong status, a record that moved on) plans no
 * commands and reports its not-applied result, which is audited like any other result. Every command is a compare-and-set: the batch
 * aborts as a whole, with no audit record and no change, when its row is not as the planner read it, and the runner then runs the
 * action again against the row's new state.
 */
export interface AdminBatchPlan<TResult> {
  readonly commands: readonly AtomicBatchCommand[]
  readonly result: TResult
}

/** How many rows a planned prune may change in its one batch, and the clock its window is judged by. */
export interface AdminBatchPrune extends IoArgs {
  readonly limit: number
  readonly now: Date
}

export interface AdminBatchPruneOutcome { readonly deleted: number; readonly drained: boolean }

export interface AdminJobBatchPlans {
  requeue(args: IoArgs & { readonly job: StoredJob; readonly requester: JobRequester; readonly now: Date }): Promise<AdminBatchPlan<JobTransitionResult>>
  cancel(args: IoArgs & { readonly job: StoredJob; readonly requester: JobRequester; readonly now: Date; readonly reason?: string }): Promise<AdminBatchPlan<JobTransitionResult>>
  /** Plans the deletion of at most `limit` finished jobs whose completion is older than `completedTtlMs`, with their execution history. */
  prune(args: AdminBatchPrune & { readonly completedTtlMs: number }): Promise<AdminBatchPlan<AdminBatchPruneOutcome>>
  /** Optional, for a dry run: how many jobs `prune` would select now (the same condition and cutoff), at most `cap`. A read; it plans no batch. */
  countPrunable?(args: AdminBatchPrune & { readonly completedTtlMs: number; readonly cap: number }): Promise<PruneCount>
}

export interface AdminWorkflowBatchPlans {
  reopenCompensation(args: IoArgs & { readonly instance: WorkflowInstance; readonly now: Date }): Promise<AdminBatchPlan<boolean>>
  /** Optional: needed by `workflows.migrate`. Plans the compare-and-set of a core-issued migration plan against the instance as it was read. */
  migrateVersion?(args: IoArgs & { readonly instance: WorkflowInstance; readonly plan: WorkflowMigrationPlan; readonly now: Date }): Promise<AdminBatchPlan<boolean>>
}

export interface AdminOutboxBatchPlans {
  requeue(args: IoArgs & { readonly key: OutboxDeliveryKey }): Promise<AdminBatchPlan<boolean>>
  prune(args: AdminBatchPrune & { readonly publishedTtlMs: number }): Promise<AdminBatchPlan<AdminBatchPruneOutcome>>
  /** Optional, for a dry run: how many delivery records `prune` would select now (the same condition and cutoff), at most `cap`. A read; it plans no batch. */
  countPrunable?(args: AdminBatchPrune & { readonly publishedTtlMs: number; readonly cap: number }): Promise<PruneCount>
}

/** The job ports an operator tool uses: the application's own store, its operator extension, and the prune ports it implements. */
export interface AdminJobPorts {
  readonly store: Pick<JobStore, "getById" | "cancel">
  readonly admin: JobAdminPort
  /** Needed by `jobs.prune`. */
  readonly retention?: JobRetentionPort
  /** Needed by `jobs.prune-progress`. */
  readonly progressRetention?: JobProgressRetentionPort
  /** The planners of an `atomicBatchAdminPorts` binding. */
  readonly batch?: AdminJobBatchPlans
}

export interface AdminWorkflowPorts {
  readonly store: Pick<WorkflowStore, "get" | "cancel">
  readonly admin: WorkflowAdminPort
  /** Needed by `workflows.prune-signals`. */
  readonly signalRetention?: WorkflowSignalRetentionPort
  /** Needed by `workflows.prune-instances`. */
  readonly instanceRetention?: WorkflowInstanceRetentionPort
  readonly batch?: AdminWorkflowBatchPlans
  /** Needed by `workflows.migrate`: the registry holding the definition versions and upcasters a migration is planned against. */
  readonly registry?: WorkflowRegistry
}

/** The temporal history port of an operator tool. Needed by `temporal.prune`. */
export interface AdminTemporalPorts {
  readonly retention: TemporalRetentionPort
}

/** The sequence ports of an operator tool. `definitions` names the sequences `sequence.prune` may prune: the cutoff period comes from a definition's reset and time zone. */
export interface AdminSequencePorts {
  readonly retention: SequenceRetentionPort
  readonly definitions: readonly SequenceDefinition[]
}

export interface AdminOutboxPorts {
  readonly store: Pick<OutboxStore, "get">
  readonly admin: OutboxAdminPort
  /** Needed by `outbox.prune` (published delivery records). */
  readonly retention?: OutboxRetentionPort
  /** Needed by `outbox.prune-table` (delivered rows of the transactional outbox table). */
  readonly tableRetention?: OutboxTableRetentionPort
  readonly batch?: AdminOutboxBatchPlans
}

/**
 * The framework schema port of an operator tool: the adapter's own migrator for the application's database, over a connection of
 * its own (a schema change is not part of the operation's transaction: MySQL commits DDL implicitly and PostgreSQL holds the
 * advisory lock on a session). `apply` never throws once it has changed anything: it reports the migration that failed.
 */
export interface AdminSchemaPorts {
  status(request?: SchemaRequest, io?: IoContext): Promise<SchemaStatusView>
  apply(request?: SchemaRequest, io?: IoContext): Promise<SchemaApplyResult>
}

/** Where the schema port takes its `io`: the optional first parameter of both methods. */
export const SCHEMA_ADMIN_IO: IoSpec<AdminSchemaPorts> = Object.freeze({ status: 1, apply: 1 })

/**
 * What the application is asked for to run one action as its operator. The route names the operation the action runs as
 * (`xonava.admin.<action>`): the request context returned must carry exactly this route, because the pipeline refuses a request
 * bound to any other operation. `signal` is the run's cancellation (SIGINT in the CLI) and `deadline` its RFC 3339 expiry.
 */
export interface OperatorRequest {
  readonly action: AdminAction["action"]
  readonly operationKey: string
  readonly route: CompiledRouteBindingRef
  readonly requestId: string
  readonly correlationId: string
  readonly signal: AbortSignal
  readonly deadline: string
}

/** The application's authorization decision for one action: its policies, not the CLI's. A mutation must return a plan (strict mutation authority is the default). */
export type AdminAuthorizer = (args: { readonly action: AdminAction; readonly operation: AuthorizationOperationContext }) => AuthorizationDecision | Promise<AuthorizationDecision>

/**
 * The composed application an operator tool runs against. It is what a config module exports (`defineOperationsConfig`): the
 * same operation environment and stores the application serves requests with, the identity of the operator, and the
 * application's own authorization.
 */
export interface OperationsConfig {
  /** The application's operation environment (persistence, runtime capabilities, audit and outbox sinks, clock, telemetry). It must not carry a request: the operator's request is resolved per action. */
  readonly environment: OperationEnvironment
  /** Resolves the operator for one action: a complete, valid request context (identity, scope, authority provenance, route). Called once per action, never cached. */
  readonly operator: (request: OperatorRequest) => RequestContext | Promise<RequestContext>
  readonly authorize: AdminAuthorizer
  readonly jobs?: AdminPortsBinding<AdminJobPorts>
  readonly workflows?: AdminPortsBinding<AdminWorkflowPorts>
  readonly outbox?: AdminPortsBinding<AdminOutboxPorts>
  readonly temporal?: AdminPortsBinding<AdminTemporalPorts>
  readonly sequence?: AdminPortsBinding<AdminSequencePorts>
  /** The framework schema migrator (`schema.status`, `schema.apply`; `xonava migrate`, `xonava doctor`). */
  readonly schema?: AdminSchemaPorts
  /** Deadline of one action in milliseconds; defaults to 60 000. A command line `--timeout` overrides it. */
  readonly defaultTimeoutMs?: number
}

export const DEFAULT_ADMIN_TIMEOUT_MS = 60_000
export const MAX_ADMIN_TIMEOUT_MS = 24 * 60 * 60 * 1000

function methods(value: unknown, names: readonly string[], label: string): void {
  if (typeof value !== "object" || value === null) throw new ConfigurationError(`${label} must be an object`)
  for (const name of names) if (typeof (value as Record<string, unknown>)[name] !== "function") throw new ConfigurationError(`${label}.${name} must be a function`)
}

/** Checks the ports a binding returned. Runs for every bind, so a store built over the operation's transaction is validated like any other. */
export function checkJobPorts(ports: AdminJobPorts): AdminJobPorts {
  methods(ports, [], "jobs")
  methods(ports.store, ["getById", "cancel"], "jobs.store")
  methods(ports.admin, ["list", "requeue"], "jobs.admin")
  optionalMethods(ports.retention, ["prune"], "jobs.retention")
  optionalMethods(ports.progressRetention, ["prune"], "jobs.progressRetention")
  batchMethods(ports, ["requeue", "cancel", "prune"], "jobs")
  return ports
}

export function checkWorkflowPorts(ports: AdminWorkflowPorts): AdminWorkflowPorts {
  methods(ports, [], "workflows")
  methods(ports.store, ["get", "cancel"], "workflows.store")
  methods(ports.admin, ["list", "reopenCompensation"], "workflows.admin")
  optionalMethods(ports.signalRetention, ["prune"], "workflows.signalRetention")
  optionalMethods(ports.instanceRetention, ["pruneInstances"], "workflows.instanceRetention")
  batchMethods(ports, ["reopenCompensation"], "workflows")
  if (ports.admin.migrateVersion !== undefined) methods(ports.admin, ["migrateVersion"], "workflows.admin")
  optionalMethods(ports.registry, ["get", "decode"], "workflows.registry")
  if (ports.batch?.migrateVersion !== undefined) methods(ports.batch, ["migrateVersion"], "workflows.batch")
  return ports
}

export function checkSchemaPorts(ports: unknown): AdminSchemaPorts {
  methods(ports, ["status", "apply"], "schema")
  return ports as AdminSchemaPorts
}

export function checkTemporalPorts(ports: AdminTemporalPorts): AdminTemporalPorts {
  methods(ports, [], "temporal")
  methods(ports.retention, ["prune"], "temporal.retention")
  return ports
}

export function checkSequencePorts(ports: AdminSequencePorts): AdminSequencePorts {
  methods(ports, [], "sequence")
  methods(ports.retention, ["prune"], "sequence.retention")
  if (!Array.isArray(ports.definitions)) throw new ConfigurationError("sequence.definitions must be an array of sequence definitions")
  return ports
}

export function checkOutboxPorts(ports: AdminOutboxPorts): AdminOutboxPorts {
  methods(ports, [], "outbox")
  methods(ports.store, ["get"], "outbox.store")
  methods(ports.admin, ["list", "requeue"], "outbox.admin")
  optionalMethods(ports.retention, ["prune"], "outbox.retention")
  optionalMethods(ports.tableRetention, ["prune"], "outbox.tableRetention")
  batchMethods(ports, ["requeue", "prune"], "outbox")
  return ports
}

function batchMethods(ports: { readonly batch?: object | undefined }, names: readonly string[], label: string): void {
  if (ports.batch !== undefined) methods(ports.batch, names, `${label}.batch`)
}

function optionalMethods(value: unknown, names: readonly string[], label: string): void {
  if (value !== undefined) methods(value, names, label)
}

/**
 * Validates and freezes an operations config. Fails closed with a `ConfigurationError`: a missing environment, operator or
 * authorizer, an environment that already carries a request (the operator is resolved per action, never ambient), a port
 * without its methods, or an invalid timeout. A group of ports is optional; an action whose ports are absent is refused at run time.
 */
export function defineOperationsConfig(config: OperationsConfig): Readonly<OperationsConfig> {
  if (typeof config !== "object" || config === null) throw new ConfigurationError("An operations config must be an object")
  const environment = config.environment as unknown
  if (typeof environment !== "object" || environment === null || (environment as { persistence?: unknown }).persistence === undefined || (environment as { services?: unknown }).services === undefined) throw new ConfigurationError("Operations config requires the application's operation environment (createOperationContext)")
  if ((environment as { request?: unknown }).request !== undefined) throw new ConfigurationError("The operations environment must not carry a request: the operator is resolved for each action")
  if (typeof config.operator !== "function") throw new ConfigurationError("Operations config requires an operator resolver")
  if (typeof config.authorize !== "function") throw new ConfigurationError("Operations config requires an authorizer: the CLI never decides authority itself")
  if (config.defaultTimeoutMs !== undefined && (!Number.isSafeInteger(config.defaultTimeoutMs) || config.defaultTimeoutMs < 1 || config.defaultTimeoutMs > MAX_ADMIN_TIMEOUT_MS)) throw new ConfigurationError(`defaultTimeoutMs must be an integer from 1 to ${MAX_ADMIN_TIMEOUT_MS}`)
  if (config.schema !== undefined) checkSchemaPorts(config.schema)
  for (const group of ["jobs", "workflows", "outbox", "temporal", "sequence"] as const) {
    const binding = config[group] as unknown
    if (binding === undefined) continue
    if (typeof binding !== "object" || binding === null || typeof (binding as { bind?: unknown }).bind !== "function" || typeof (binding as { joinsOperationTransaction?: unknown }).joinsOperationTransaction !== "boolean") {
      throw new ConfigurationError(`${group} must be an AdminPortsBinding: { joinsOperationTransaction: boolean, bind(persistence) }`)
    }
    const atomicBatch = (binding as { atomicBatch?: unknown }).atomicBatch
    if (atomicBatch !== undefined && typeof atomicBatch !== "boolean") throw new ConfigurationError(`${group}.atomicBatch must be a boolean`)
    if (atomicBatch === true && (binding as { joinsOperationTransaction: boolean }).joinsOperationTransaction) throw new ConfigurationError(`${group} cannot both join the operation's transaction and plan atomic batches, because a run commits one way. Fix: bind it one way: set joinsOperationTransaction or atomicBatch, not both.`)
  }
  return Object.freeze({ ...config })
}

/**
 * Ports that are not on the operation's transaction, such as stores that open their own connection or a database without
 * interactive transactions (D1). Reads work through them; every action that changes data is refused, because it could not commit
 * atomically with its audit record.
 */
export function staticAdminPorts<T extends object>(ports: T): AdminPortsBinding<T> {
  return { joinsOperationTransaction: false, bind: () => ports }
}

/**
 * Ports whose changes run as one semantic atomic batch with the action's audit record, for a persistence provider without
 * interactive transactions (D1). The ports carry `batch` planners that read the row an action changes and return the
 * compare-and-set commands; reads go through the ports as usual. An action the planners do not cover is refused like any
 * action on `staticAdminPorts`. Under a persistence provider that has interactive transactions these ports are refused for every
 * change: the stores are not on the operation's transaction, so the batch fallback is the only way they could commit with the audit.
 */
export function atomicBatchAdminPorts<T extends object>(ports: T): AdminPortsBinding<T> {
  return { joinsOperationTransaction: false, atomicBatch: true, bind: () => ports }
}
