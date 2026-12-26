import { bindAuthorityTraceContext, injectTraceContext } from "../telemetry/tracing"
import { assertMatchingPersistenceScope, createReadOnlyPersistenceProvider, type PersistenceProvider, type ReadOnlyPersistenceProvider } from "../persistence/provider"
import { defaultAuditSanitizer, type AuditSink, type AuditSinkFactory } from "../events/durability/audit"
import { requireCapability, requireRuntimeCapability, type RuntimeCapabilities } from "../bootstrap/runtimeCapabilities"
import { normalizeOutboxRecord, type ClassifiedNewOutboxRecord, type OutboxSinkFactory } from "../events/durability/outbox"
import type { AbacWriteEnforcer } from "../security/abac"
import type { AuthorizationFactRevalidator } from "../security/authorizationFacts"
import type { AuthorizedExecutionPlan } from "../security/authorizedExecutionPlan"
import { createDurableExecutionAuthority, executionAuthorityBasisFromPlan, type CreateDurableExecutionAuthorityArgs, type DurableExecutionAuthorityV1 } from "../security/durableExecutionAuthority"
import type { RequestContext } from "../domain/requestContext"
import { ConfigurationError, EffectCollectorDisposedError, EffectNotDeferrableError, EffectRegistrationClosedError, UntypedEffectError } from "../domain/errors"
import { OperationEffectCollector, type CommitMarkerEntry } from "./operationEffectCollector"
import { assertIssuedOperationEffect, commitOnlyEffect, type CommitOnlyEffect, type OperationEffect, type RetrySafeEffect, type RetrySafeEffectContext } from "./operationEffect"
import { createOperationServices, type OperationServices } from "./operationServices"
import type { InternalOperationRunContext, OperationEnvironment, OperationRunContext } from "./operationRunContext"
import { assertExecutionActive, createExecutionDeadline, type Clock, type ExecutionDeadline } from "./deadline"
import { DEFAULT_EXECUTION_BUDGET, validateExecutionBudget, type ExecutionBudget } from "./executionBudget"
import type { TelemetryPort } from "../telemetry/telemetry"
import type { OperationDefinition } from "./operationDefinition"

export type { OperationEnvironment, OperationRunContext }

export interface ReadOperationContext {
  readonly operationId: string
  readonly correlationId?: string
  readonly request?: RequestContext
  readonly persistence: ReadOnlyPersistenceProvider
  readonly services: OperationServices
  readonly signal: AbortSignal
  readonly deadline: ExecutionDeadline
}

/**
 * Runs a child operation as part of the calling operation. The child inherits
 * identity, scope, correlation, signal, and deadline, runs its own
 * authorization, and counts against the nesting-depth budget. Inside a
 * transaction it joins the parent's transaction: its writes and durable
 * effects commit or roll back with the parent, and its post-commit work runs
 * only after the parent commits. A failed child fails the parent.
 */
export type NestedOperationInvoke = <TInput, TResult, TCommand = unknown>(definition: OperationDefinition<TInput, TResult, TCommand>, input: TInput) => Promise<TResult>

/** Context passed to a read operation's `execute`. Only read operations may be invoked. */
export interface ReadExecutionContext extends ReadOperationContext {
  readonly invoke: NestedOperationInvoke
}

/** Minimal read-only surface used exclusively while deciding authorization. */
export interface AuthorizationOperationContext extends ReadOperationContext {
  readonly enforceAbac?: AbacWriteEnforcer
}

/** Minimal read-only surface used by deterministic input preparation hooks. */
export interface PreparationOperationContext extends ReadOperationContext {}

/**
 * What a mutation chooses when it hands work to a worker. The identity, scope, causation (this operation) and basis (the
 * operation's authorization plan) always come from the running operation, never from the caller.
 */
export interface CaptureExecutionAuthorityArgs {
  /** Version of the job or workflow definition the work is enqueued for. */
  readonly definitionVersion: number
  /** Default `exact`; `at-least` lets a newer definition (an upcast job) run it. */
  readonly definitionVersionRule?: CreateDurableExecutionAuthorityArgs["definitionVersionRule"]
  /** Default `{ kind: "none" }`. */
  readonly revalidation?: CreateDurableExecutionAuthorityArgs["revalidation"]
  /** Default: the request scope. May only narrow it (platform or system to a tenant). */
  readonly scope?: CreateDurableExecutionAuthorityArgs["scope"]
}

export interface MutationOperationContext {
  readonly operationId: string
  readonly correlationId?: string
  readonly request?: RequestContext
  readonly persistence: PersistenceProvider
  readonly services: OperationServices
  readonly signal: AbortSignal
  readonly deadline: ExecutionDeadline
  readonly enforceAbac?: AbacWriteEnforcer
  readonly invoke: NestedOperationInvoke
  addDurableEffect(entry: { name: string; outbox: ClassifiedNewOutboxRecord }): void
  /** Untyped commit-only effect. Refused with `UntypedEffectError` unless the environment sets `strictEffectTyping: false` (strict by default since 0.7.0); prefer `addEffect(commitOnlyEffect(...))`. */
  addBestEffortEffect(name: string, execute: (operation?: PostCommitContext) => Promise<void>): void
  /**
   * Registers an effect issued by `retrySafeEffect` (runs now, inside this attempt, so a whole-operation retry runs it
   * once per attempt) or `commitOnlyEffect` (deferred to commit and discarded when this attempt is rolled back or
   * retried, so it runs exactly once). Await it. See docs/spec/operations.md, "Effect typing".
   */
  addEffect(effect: OperationEffect): Promise<void>
  /**
   * Captures the authority deferred work (a job, a workflow instance, a schedule) will run under, from THIS operation's trusted
   * request and authorization plan. Pass the result to the job store's `enqueue`, the workflow store's `start`, or a schedule
   * record. Throws when the operation has no request context: there is no ambient fallback.
   */
  captureExecutionAuthority(args: CaptureExecutionAuthorityArgs): DurableExecutionAuthorityV1
  /**
   * Runs one step in a savepoint, on the transaction the operation already holds (declare `atomicity.savepoints: true`; a
   * provider that cannot prove savepoints refuses it before any I/O). `step` receives a context of this same shape whose
   * `persistence`, `invoke`, effects and `savepoint` belong to the step. When `step` throws, everything it did is dropped
   * together: its writes (rolled back to the savepoint), the outbox records and commit-only effects it registered, the
   * retry-safe effects it held, and the audit records and receipts of nested operations it invoked. The step's error is rethrown
   * unchanged and the operation continues. When `step` returns, its work joins this context. Savepoints nest; while one runs, this
   * context and every enclosing one refuse all use (a use of a context after its step ended is refused too). Retry-safe effects
   * registered in a step run, in order, when the outermost savepoint succeeds. See docs/spec/operations.md, "Savepoints".
   */
  savepoint<TResult>(step: (operation: MutationOperationContext) => Promise<TResult>): Promise<TResult>
}

export interface RepresentationContext {
  readonly operationId: string
  readonly correlationId?: string
  readonly request?: RequestContext
  readonly services: OperationServices
  readonly signal: AbortSignal
  readonly deadline: ExecutionDeadline
  readonly metadata?: Record<string, unknown>
}

export interface PostCommitContext {
  readonly operationId: string
  readonly correlationId?: string
  readonly request?: RequestContext
  readonly services: OperationServices
  readonly signal: AbortSignal
  readonly deadline: ExecutionDeadline
  readonly metadata?: Record<string, unknown>
  addBestEffortEffect(name: string, execute: (operation?: PostCommitContext) => Promise<void>): void
  /** Registers a `commit-only` effect to run after this one. A `retry-safe` effect is refused: the attempt it would run in is over. */
  addEffect(effect: OperationEffect): Promise<void>
}

export interface CreateOperationContextArgs {
  persistence: PersistenceProvider
  /** What the platform offers. Default: nothing, so work that needs a capability is refused. */
  runtimeCapabilities?: RuntimeCapabilities
  request?: RequestContext
  auditSink?: AuditSink
  auditSanitizer?: (value: unknown) => unknown
  enforceAbac?: AbacWriteEnforcer
  authorizationFactRevalidator?: AuthorizationFactRevalidator
  auditSinkFactory?: AuditSinkFactory
  outboxSinkFactory?: OutboxSinkFactory
  /** Secret for keyed `hash` masking (>= 16 bytes); without it `hash` masks redact. */
  maskingKey?: Uint8Array
  /**
   * Strict mutation authority: an allowed mutation whose authorizer returns no
   * plan fails closed with a ForbiddenError. Use `createUnrestrictedMutationPlan`
   * for deliberately unconstrained mutations. On by default since 0.5.0: only an
   * explicit `false` opts out (the lenient legacy behaviour). Atomic-batch mutations
   * then need `commands: "semantic"` on their definition; opaque commands are refused.
   */
  requireMutationPlan?: boolean
  /**
   * Strict effect typing: an untyped `addBestEffortEffect` fails closed with `UntypedEffectError`; effects must be
   * issued by `retrySafeEffect` or `commitOnlyEffect` and registered with `addEffect`. On by default since 0.7.0:
   * only an explicit `false` opts out (untyped effects then run once after commit, as in 0.6.x). Nested operations
   * inherit the resolved value.
   */
  strictEffectTyping?: boolean
  /** Alerting hook for best-effort post-commit failures; see OperationEnvironment. */
  onCommittedEffectFailure?: import("./committedEffectFailure").CommittedEffectFailureHandler
  /** Adapter-only commit participants. Never exposed on callback contexts. */
  commitMarkers?: readonly CommitMarkerEntry[]
  services?: OperationServices
  clock?: Clock
  idGenerator?: () => string
  telemetry?: TelemetryPort
  /** Optional distributed tracing (see TracingPort); no spans without it. */
  tracing?: import("../telemetry/tracing").TracingPort
  /** Optional metrics (see MetricsPort). */
  metrics?: import("../telemetry/metrics").MetricsPort
  /**
   * The span or context each operation run of this environment is a child of: an HTTP request span, or the `traceContext` of a
   * job or workflow step. Never pass a caller's header here unless you trust the caller.
   */
  traceParent?: import("../telemetry/tracing").SpanHandle | import("../telemetry/tracing").TraceContext
  signal?: AbortSignal
  deadline?: ExecutionDeadline
  executionBudget?: ExecutionBudget
  /** Runs each operation inside a labelled scope, for an observer such as the query monitor. */
  runWithin?: import("../execution/runWithin").RunWithin
}

const NO_RUNTIME_CAPABILITIES: RuntimeCapabilities = Object.freeze({ deferredExecution: false, cache: false })

/** Create reusable services and persistence configuration. Effects are run-scoped only. */
export function createOperationContext<TPersistence extends PersistenceProvider>(
  args: CreateOperationContextArgs & { persistence: TPersistence },
): OperationEnvironment<TPersistence> {
  const providedServices = args.services
  const services = providedServices
    ? Object.freeze({
      clock: providedServices.clock,
      idGenerator: providedServices.idGenerator,
      telemetry: providedServices.telemetry,
      ...(providedServices.tracing !== undefined ? { tracing: providedServices.tracing } : {}),
      ...(providedServices.metrics !== undefined ? { metrics: providedServices.metrics } : {}),
    })
    : createOperationServices({
    ...(args.clock !== undefined ? { clock: args.clock } : {}),
    ...(args.idGenerator !== undefined ? { idGenerator: args.idGenerator } : {}),
    ...(args.telemetry !== undefined ? { telemetry: args.telemetry } : {}),
    ...(args.tracing !== undefined ? { tracing: args.tracing } : {}),
    ...(args.metrics !== undefined ? { metrics: args.metrics } : {}),
  })
  const executionBudget = validateExecutionBudget(args.executionBudget ?? DEFAULT_EXECUTION_BUDGET)
  return {
    persistence: args.persistence,
    runtimeCapabilities: args.runtimeCapabilities ?? NO_RUNTIME_CAPABILITIES,
    ...(args.request !== undefined ? { request: args.request } : {}),
    services,
    ...(args.traceParent !== undefined ? { traceParent: args.traceParent } : {}),
    signal: args.signal ?? new AbortController().signal,
    // The environment is reusable: without an explicit deadline every run gets
    // its own `executionBudget.maxDurationMs` from when it starts.
    ...(args.deadline !== undefined ? { deadline: args.deadline } : {}),
    executionBudget,
    nestingDepth: 0,
    ...(args.auditSink !== undefined ? { auditSink: args.auditSink } : {}),
    auditSanitizer: args.auditSanitizer ?? defaultAuditSanitizer,
    ...(args.enforceAbac !== undefined ? { enforceAbac: args.enforceAbac } : {}),
    ...(args.authorizationFactRevalidator !== undefined ? { authorizationFactRevalidator: args.authorizationFactRevalidator } : {}),
    ...(args.auditSinkFactory !== undefined ? { auditSinkFactory: args.auditSinkFactory } : {}),
    ...(args.outboxSinkFactory !== undefined ? { outboxSinkFactory: args.outboxSinkFactory } : {}),
    ...(args.onCommittedEffectFailure !== undefined ? { onCommittedEffectFailure: args.onCommittedEffectFailure } : {}),
    ...(args.maskingKey !== undefined ? { maskingKey: args.maskingKey } : {}),
    ...(args.runWithin !== undefined ? { runWithin: args.runWithin } : {}),
    requireMutationPlan: args.requireMutationPlan !== false,
    strictEffectTyping: args.strictEffectTyping !== false,
    ...(args.commitMarkers !== undefined ? { commitMarkers: args.commitMarkers } : {}),
  }
}

export function createOperationRunContext<TPersistence extends PersistenceProvider>(
  environment: OperationEnvironment<TPersistence>,
  options?: { operationId?: string; correlationId?: string; effectFailures?: Array<{ phase: string; effectName: string; error: unknown }>; traceSpan?: import("../telemetry/tracing").SpanHandle },
): InternalOperationRunContext<TPersistence> {
  const internalEnvironment = environment as OperationEnvironment & { readonly commitMarkers?: readonly CommitMarkerEntry[] }
  const correlationId = options?.correlationId ?? environment.request?.correlationId ?? environment.request?.requestId
  const executionBudget = validateExecutionBudget(environment.executionBudget ?? DEFAULT_EXECUTION_BUDGET)
  const combined = combineSignals(environment.signal, environment.request?.signal)
  const signal = combined.signal
  const deadline = earliestDeadline(
    environment.deadline ?? createExecutionDeadline(new Date(environment.services.clock.now().getTime() + executionBudget.maxDurationMs)),
    environment.request?.deadline,
  )
  const operationId = options?.operationId ?? environment.services.idGenerator()
  const collector = new OperationEffectCollector(
    internalEnvironment.commitMarkers ? { commitMarkers: [...internalEnvironment.commitMarkers] } : undefined,
  )
  if (combined.detach) {
    const dispose = collector.dispose.bind(collector)
    const detach = combined.detach
    collector.dispose = () => { detach(); dispose() }
  }

  return createRunContext(
    { ...environment, signal, deadline, executionBudget, nestingDepth: environment.nestingDepth ?? 0, ...(options?.traceSpan !== undefined ? { traceSpan: options.traceSpan } : {}) },
    collector,
    operationId,
    correlationId,
    options?.effectFailures ?? [],
  )
}

/**
 * The operation stops when either the environment or the request is
 * cancelled. AbortSignal.any holds its sources weakly, so nothing outlives the
 * run. Runtimes without it get a manual combination whose listeners are
 * detached when the run is disposed.
 */
function combineSignals(environment: AbortSignal | undefined, request: AbortSignal | undefined): { signal: AbortSignal; detach?: () => void } {
  if (!request || request === environment) return { signal: environment ?? new AbortController().signal }
  if (!environment) return { signal: request }
  if (typeof AbortSignal.any === "function") return { signal: AbortSignal.any([environment, request]) }
  const controller = new AbortController()
  const sources = [environment, request]
  const detach = (): void => { for (const source of sources) source.removeEventListener("abort", onAbort) }
  function onAbort(this: AbortSignal): void { detach(); controller.abort(this.reason) }
  for (const source of sources) {
    if (source.aborted) { controller.abort(source.reason); return { signal: controller.signal } }
  }
  for (const source of sources) source.addEventListener("abort", onAbort, { once: true })
  return { signal: controller.signal, detach }
}

/** The request deadline (validated RFC 3339 instant) can only shorten the operation's budget. */
function earliestDeadline(deadline: ExecutionDeadline, requestDeadline: string | undefined): ExecutionDeadline {
  if (requestDeadline === undefined) return deadline
  const requested = Date.parse(requestDeadline)
  return Number.isFinite(requested) && requested < deadline.expiresAt.getTime() ? createExecutionDeadline(new Date(requested)) : deadline
}

/**
 * Binds a live request's compiled route identity to the operation selected for
 * execution. Background and internal operations have no request and remain
 * intentionally supported.
 */
export function assertRequestBoundToOperation(
  operation: Pick<InternalOperationRunContext, "request">,
  operationKey: string,
): void {
  const route = operation.request?.route
  if (!route) return
  if (route.operationKey !== operationKey) {
    throw new ConfigurationError(
      `Request route "${route.routeKey}" is bound to operation "${route.operationKey}" and cannot run operation "${operationKey}". Fix: invoke the operation the route is bound to, or bind the route to "${operationKey}".`,
    )
  }
}

function createRunContext<TPersistence extends PersistenceProvider>(
  environment: OperationEnvironment<TPersistence> & Required<Pick<OperationEnvironment<TPersistence>, "signal" | "deadline" | "executionBudget" | "nestingDepth">>,
  collector: OperationEffectCollector,
  operationId: string,
  correlationId: string | undefined,
  effectFailures: Array<{ phase: string; effectName: string; error: unknown }>,
): InternalOperationRunContext<TPersistence> {
  const context: InternalOperationRunContext<TPersistence> = {
    ...environment,
    // Concrete boolean for every run: unset is strict, and nested runs inherit this value.
    requireMutationPlan: environment.requireMutationPlan !== false,
    strictEffectTyping: environment.strictEffectTyping !== false,
    operationId,
    ...(correlationId !== undefined ? { correlationId } : {}),
    effects: collector,
    get isDisposed() { return collector.isDisposed },
    get outboxRecords() { return collector.outboxRecords },
    get bestEffortEffects() { return collector.bestEffortEffects },
    get commitMarkers() { return collector.commitMarkers },
    effectFailures,
    requireRuntimeCapability: (capability) => requireRuntimeCapability(environment.runtimeCapabilities, capability),
    addOutboxRecord: (record) => collector.addOutboxRecord(normalizeOutboxRecord(record, {
      id: record.id ?? environment.services.idGenerator(),
      occurredAt: record.occurredAt ?? environment.services.clock.now(),
    })),
    addDurableEffect: ({ name, outbox }) => {
      if (!name || typeof name !== "string") {
        throw new ConfigurationError("addDurableEffect requires a non-empty effect name.")
      }
      collector.addOutboxRecord(normalizeOutboxRecord(outbox, {
        id: outbox.id ?? environment.services.idGenerator(),
        occurredAt: outbox.occurredAt ?? environment.services.clock.now(),
      }))
    },
    addBestEffortEffect: (name, execute) => {
      if (environment.strictEffectTyping !== false) {
        throw new UntypedEffectError("Strict effect typing refuses an effect that has no core-issued kind, because the framework cannot tell whether it is safe to run again after a retry. Fix: create it with commitOnlyEffect or retrySafeEffect and register it with addEffect.", { effectName: typeof name === "string" ? name.slice(0, 128) : "" })
      }
      requireCapability(environment.runtimeCapabilities, "deferredExecution")
      collector.addBestEffortEffect(name, execute)
    },
    addCoreEffect: (effect) => {
      assertIssuedOperationEffect(effect)
      requireCapability(environment.runtimeCapabilities, "deferredExecution")
      collector.addBestEffortEffect(effect.name, postCommitRunner(effect))
    },
    addEffect: async (effect) => {
      assertIssuedOperationEffect(effect)
      if (effect.effectKind === "commit-only") {
        deferCommitOnly(environment, collector, effect)
        return
      }
      assertAttemptOpen(collector)
      assertExecutionActive(environment.signal, environment.deadline, environment.services.clock)
      await effect.run(createRetrySafeEffectContext(environment, operationId, correlationId))
    },
    withPersistence: (persistence) => {
      assertMatchingPersistenceScope(context.persistence, persistence)
      return createRunContext(
        { ...environment, persistence },
        collector,
        operationId,
        correlationId,
        effectFailures,
      )
    },
    withSavepoint: (persistence) => {
      assertMatchingPersistenceScope(context.persistence, persistence)
      if (environment.nestingDepth + 1 > environment.executionBudget.maxNestingDepth) {
        throw new ConfigurationError(`Savepoint refused: nesting depth exceeds the execution budget of ${environment.executionBudget.maxNestingDepth}. Fix: flatten the nested savepoints, or raise executionBudget.maxNestingDepth.`)
      }
      return createRunContext(
        { ...environment, persistence, nestingDepth: environment.nestingDepth + 1 },
        collector,
        operationId,
        correlationId,
        effectFailures,
      )
    },
    takePreCommitEffects: () => collector.takePreCommitEffects(),
    takeDeferredEffects: () => collector.takeDeferredEffects(),
    dispose: () => collector.dispose(),
  }
  return context
}

/**
 * Defers a commit-only effect. It is refused, never run early or twice, when the run cannot hold it until commit: the
 * deferred-execution capability is missing, the deferred budget is spent, or the run no longer accepts effects.
 */
function deferCommitOnly(environment: OperationEnvironment, collector: OperationEffectCollector, effect: CommitOnlyEffect): void {
  if (environment.runtimeCapabilities.deferredExecution !== true) {
    throw new EffectNotDeferrableError("A commit-only effect cannot be deferred to commit because the runtime lacks the deferredExecution capability, and running it early could run it twice after a retry. Fix: provide the deferredExecution runtime capability, or register a retrySafeEffect instead.", { reason: "deferred-execution-unavailable", effectName: effect.name })
  }
  if (collector.isDisposed) throw new EffectCollectorDisposedError("Operation run has been disposed; late effect registration is not allowed.")
  if (collector.deferredBudgetExhausted) {
    throw new EffectNotDeferrableError("A commit-only effect cannot be deferred: the deferred effect budget is spent, and running it now could run it twice after a retry. Fix: register fewer deferred effects in this operation, or raise the deferred effect budget.", { reason: "deferred-budget-exhausted", effectName: effect.name })
  }
  collector.addBestEffortEffect(effect.name, postCommitRunner(effect))
}

/** The pipeline always hands a deferred effect its post-commit context; a missing one is a core bug and fails closed. */
function postCommitRunner(effect: CommitOnlyEffect): (context?: PostCommitContext) => Promise<void> {
  return async (context) => {
    if (context === undefined) throw new ConfigurationError(`Commit-only effect ${effect.name} ran without a post-commit context, so it has nothing to commit against. Fix: run it only from the post-commit phase the framework opens after commit.`)
    await effect.run(context)
  }
}

/** A retry-safe effect runs inside an attempt: it is refused once the run is disposed or its transaction has closed. */
export function assertAttemptOpen(collector: OperationEffectCollector): void {
  if (collector.isDisposed) throw new EffectCollectorDisposedError("Operation run has been disposed; late effect registration is not allowed.")
  if (collector.lifecycleState !== "pre-commit") throw new EffectRegistrationClosedError("A retry-safe effect runs inside the attempt that issues it; the attempt has already committed.")
}

function createRetrySafeEffectContext(environment: OperationEnvironment & { readonly signal: AbortSignal; readonly deadline: ExecutionDeadline }, operationId: string, correlationId: string | undefined): RetrySafeEffectContext {
  return Object.freeze({
    operationId,
    ...(correlationId !== undefined ? { correlationId } : {}),
    ...(environment.request !== undefined ? { request: environment.request } : {}),
    services: environment.services,
    signal: environment.signal,
    deadline: environment.deadline,
  })
}

export function createPostCommitOperationContext(operation: InternalOperationRunContext): PostCommitContext {
  const restricted: PostCommitContext = {
    operationId: operation.operationId,
    ...(operation.correlationId !== undefined ? { correlationId: operation.correlationId } : {}),
    ...(operation.request !== undefined ? { request: operation.request } : {}),
    services: operation.services,
    signal: operation.signal,
    deadline: operation.deadline,
    ...(operation.request?.metadata !== undefined ? { metadata: operation.request.metadata } : {}),
    addBestEffortEffect: (name, execute) => {
      operation.addBestEffortEffect(name, async () => execute(restricted))
    },
    addEffect: async (effect) => {
      assertIssuedOperationEffect(effect)
      if (effect.effectKind !== "commit-only") {
        throw new EffectRegistrationClosedError("A retry-safe effect cannot be registered after commit: it runs inside the attempt that issues it")
      }
      await operation.addEffect(commitOnlyEffect({ name: effect.name, run: async () => effect.run(restricted) }))
    },
  }
  return Object.freeze(restricted)
}

export function createReadOperationContext(operation: InternalOperationRunContext): ReadOperationContext {
  return Object.freeze({
    operationId: operation.operationId,
    ...(operation.correlationId !== undefined ? { correlationId: operation.correlationId } : {}),
    ...(operation.request !== undefined ? { request: operation.request } : {}),
    persistence: createReadOnlyPersistenceProvider(operation.persistence),
    services: operation.services,
    signal: operation.signal,
    deadline: operation.deadline,
  })
}

const unavailableInvoke: NestedOperationInvoke = () => Promise.reject(new ConfigurationError("Nested operation refused: this context cannot invoke other operations. Fix: invoke nested operations only from an operation's execute function."))

export function createReadExecutionContext(operation: InternalOperationRunContext, invoke: NestedOperationInvoke = unavailableInvoke): ReadExecutionContext {
  return Object.freeze({ ...createReadOperationContext(operation), invoke })
}

export function createAuthorizationOperationContext(operation: InternalOperationRunContext): AuthorizationOperationContext {
  return Object.freeze({
    operationId: operation.operationId,
    ...(operation.correlationId !== undefined ? { correlationId: operation.correlationId } : {}),
    ...(operation.request !== undefined ? { request: operation.request } : {}),
    persistence: createReadOnlyPersistenceProvider(operation.persistence),
    services: operation.services,
    signal: operation.signal,
    deadline: operation.deadline,
    ...(operation.enforceAbac !== undefined ? { enforceAbac: operation.enforceAbac } : {}),
  })
}

export function createPreparationOperationContext(operation: InternalOperationRunContext): PreparationOperationContext {
  return Object.freeze({
    operationId: operation.operationId,
    ...(operation.correlationId !== undefined ? { correlationId: operation.correlationId } : {}),
    ...(operation.request !== undefined ? { request: operation.request } : {}),
    persistence: createReadOnlyPersistenceProvider(operation.persistence),
    services: operation.services,
    signal: operation.signal,
    deadline: operation.deadline,
  })
}

/**
 * What a savepoint frame adds to the mutation context it hands to its step. Every member of the context first runs `assertActive`:
 * a context whose savepoint has ended, or that is suspended while a child savepoint runs, refuses all of it.
 */
export interface SavepointFrameHooks {
  assertActive(): void
  savepoint: MutationOperationContext["savepoint"]
  /** Holds a retry-safe effect until the outermost savepoint succeeds, so a dropped step never runs it. */
  holdRetrySafe?(effect: RetrySafeEffect): void
}

const unavailableSavepoint: MutationOperationContext["savepoint"] = () => Promise.reject(new ConfigurationError("Savepoints are not available to this operation, because savepoints are opt-in per definition. Fix: declare atomicity.savepoints on a mutation operation with required atomicity."))

export function createMutationOperationContext(operation: InternalOperationRunContext, invoke: NestedOperationInvoke = unavailableInvoke, plan?: AuthorizedExecutionPlan, frame?: SavepointFrameHooks): MutationOperationContext {
  const active = frame?.assertActive.bind(frame)
  const guarded = <TArgs extends unknown[], TResult>(call: (...args: TArgs) => TResult): ((...args: TArgs) => TResult) => active === undefined ? call : (...args) => { active(); return call(...args) }
  return Object.freeze({
    operationId: operation.operationId,
    ...(operation.correlationId !== undefined ? { correlationId: operation.correlationId } : {}),
    ...(operation.request !== undefined ? { request: operation.request } : {}),
    persistence: operation.persistence,
    services: operation.services,
    signal: operation.signal,
    deadline: operation.deadline,
    ...(operation.enforceAbac !== undefined ? { enforceAbac: operation.enforceAbac } : {}),
    // `invoke` is asynchronous: a refusal is a rejection, as for every other asynchronous member of the context.
    invoke: (active === undefined ? invoke : (<TInput, TResult, TCommand = unknown>(definition: OperationDefinition<TInput, TResult, TCommand>, input: TInput): Promise<TResult> => { try { active() } catch (error) { return Promise.reject(error) } return invoke(definition, input) })),
    addDurableEffect: guarded(operation.addDurableEffect.bind(operation)),
    addBestEffortEffect: guarded(operation.addBestEffortEffect.bind(operation)),
    addEffect: async (effect: OperationEffect): Promise<void> => {
      active?.()
      // A retry-safe effect inside a savepoint is held, never run, until the outermost savepoint has succeeded.
      if (frame?.holdRetrySafe !== undefined) {
        assertIssuedOperationEffect(effect)
        if (effect.effectKind === "retry-safe") {
          assertAttemptOpen(operation.effects)
          assertExecutionActive(operation.signal, operation.deadline, operation.services.clock)
          frame.holdRetrySafe(effect)
          return
        }
      }
      await operation.addEffect(effect)
    },
    captureExecutionAuthority: guarded((args: CaptureExecutionAuthorityArgs) => captureOperationExecutionAuthority(operation, plan, args)),
    savepoint: frame?.savepoint ?? unavailableSavepoint,
  })
}

/** Captures deferred-work authority from a running operation's request and (optional) authorization plan; see MutationOperationContext. */
export function captureOperationExecutionAuthority(operation: Pick<InternalOperationRunContext, "request" | "operationId" | "services" | "traceSpan">, plan: AuthorizedExecutionPlan | undefined, args: CaptureExecutionAuthorityArgs): DurableExecutionAuthorityV1 {
  const request = operation.request
  if (!request) throw new ConfigurationError("captureExecutionAuthority requires an operation with a request context; deferred work never runs on ambient authority")
  const authority = createDurableExecutionAuthority({
    from: { request },
    causation: { kind: "operation", operationId: operation.operationId, operationKey: request.route.operationKey },
    basis: executionAuthorityBasisFromPlan(plan),
    definitionVersion: args.definitionVersion,
    ...(args.definitionVersionRule !== undefined ? { definitionVersionRule: args.definitionVersionRule } : {}),
    ...(args.revalidation !== undefined ? { revalidation: args.revalidation } : {}),
    ...(args.scope !== undefined ? { scope: args.scope } : {}),
    now: operation.services.clock.now(),
  })
  if (operation.traceSpan !== undefined) bindAuthorityTraceContext(authority, injectTraceContext(operation.services.tracing, operation.traceSpan))
  return authority
}

export function createRepresentationContext(operation: InternalOperationRunContext): RepresentationContext {
  return Object.freeze({
    operationId: operation.operationId,
    ...(operation.correlationId !== undefined ? { correlationId: operation.correlationId } : {}),
    ...(operation.request !== undefined ? { request: operation.request } : {}),
    services: operation.services,
    signal: operation.signal,
    deadline: operation.deadline,
    ...(operation.request?.metadata !== undefined ? { metadata: operation.request.metadata } : {}),
  })
}
