import { ConfigurationError, type CompiledRouteBindingRef, type RequestContext } from "../domain"
import type { OutboxRetentionPort, OutboxTableRetentionPort } from "../events/durability/deliveryRetention"
import type { OutboxAdminPort } from "../events/durability/outboxAdmin"
import type { OutboxStore } from "../events/durability/outboxStore"
import type { JobAdminPort } from "../execution/jobAdmin"
import type { JobProgressRetentionPort, JobRetentionPort } from "../execution/jobRetention"
import type { JobStore } from "../execution/types"
import type { PersistenceProvider } from "../persistence"
import type { AuthorizationDecision, AuthorizationOperationContext, OperationEnvironment } from "../operation"
import type { WorkflowSignalRetentionPort } from "../workflow/signalRetention"
import type { WorkflowStore } from "../workflow/store"
import type { WorkflowAdminPort } from "../workflow/workflowAdmin"
import type { AdminAction } from "./types"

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
  bind(persistence: PersistenceProvider): T
}

/** The job ports an operator tool uses: the application's own store, its operator extension, and the prune ports it implements. */
export interface AdminJobPorts {
  readonly store: Pick<JobStore, "getById" | "cancel">
  readonly admin: JobAdminPort
  /** Needed by `jobs.prune`. */
  readonly retention?: JobRetentionPort
  /** Needed by `jobs.prune-progress`. */
  readonly progressRetention?: JobProgressRetentionPort
}

export interface AdminWorkflowPorts {
  readonly store: Pick<WorkflowStore, "get" | "cancel">
  readonly admin: WorkflowAdminPort
  /** Needed by `workflows.prune-signals`. */
  readonly signalRetention?: WorkflowSignalRetentionPort
}

export interface AdminOutboxPorts {
  readonly store: Pick<OutboxStore, "get">
  readonly admin: OutboxAdminPort
  /** Needed by `outbox.prune` (published delivery records). */
  readonly retention?: OutboxRetentionPort
  /** Needed by `outbox.prune-table` (delivered rows of the transactional outbox table). */
  readonly tableRetention?: OutboxTableRetentionPort
}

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
  return ports
}

export function checkWorkflowPorts(ports: AdminWorkflowPorts): AdminWorkflowPorts {
  methods(ports, [], "workflows")
  methods(ports.store, ["get", "cancel"], "workflows.store")
  methods(ports.admin, ["list", "reopenCompensation"], "workflows.admin")
  optionalMethods(ports.signalRetention, ["prune"], "workflows.signalRetention")
  return ports
}

export function checkOutboxPorts(ports: AdminOutboxPorts): AdminOutboxPorts {
  methods(ports, [], "outbox")
  methods(ports.store, ["get"], "outbox.store")
  methods(ports.admin, ["list", "requeue"], "outbox.admin")
  optionalMethods(ports.retention, ["prune"], "outbox.retention")
  optionalMethods(ports.tableRetention, ["prune"], "outbox.tableRetention")
  return ports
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
  for (const group of ["jobs", "workflows", "outbox"] as const) {
    const binding = config[group] as unknown
    if (binding === undefined) continue
    if (typeof binding !== "object" || binding === null || typeof (binding as { bind?: unknown }).bind !== "function" || typeof (binding as { joinsOperationTransaction?: unknown }).joinsOperationTransaction !== "boolean") {
      throw new ConfigurationError(`${group} must be an AdminPortsBinding: { joinsOperationTransaction: boolean, bind(persistence) }`)
    }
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
