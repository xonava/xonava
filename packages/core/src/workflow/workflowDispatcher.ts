import { METRIC_LABELS, METRIC_NAMES, recordMetric, startTimer, type MetricsPort } from "../telemetry/metrics"
import { guardStop } from "../operation/ioGuard"
import { WORKFLOW_STORE_IO } from "../operation/ioPorts"
import { systemClock, type TimerClock } from "../kernel/clock"
import type { WorkflowFence, WorkflowStore } from "../workflow/store"
import type { WorkflowChildStore } from "./childWorkflows"
import { applyWorkflowStep, completeCompensation, createWorkflowFailure, failCompensation, failWorkflowStep, isStalledWorkflowAttempt, markWorkflowAttemptStalled, releaseWorkflowClaim, scheduleWorkflowRetry } from "./workflowStateMachine"
import { createWorkflowContext } from "./workflowContext"
import { WorkflowDefinitionError, WorkflowLeaseLostError, WorkflowStateError, WorkflowVersionError } from "./workflowErrors"
import type { WorkflowRegistry } from "./workflowRegistry"
import type { WorkflowChildResult, WorkflowChildStart, WorkflowDefinition, WorkflowInstance, WorkflowSignal, WorkflowStepDefinition, WorkflowStepResult } from "./types"
import { TimeoutError } from "../domain/errors"
import { SPAN_ATTRIBUTES, SPAN_NAMES, endSpanError, endSpanFailed, endSpanOk, startSpan, injectTraceContext, parseTraceContext, type TraceContext, type TracingPort } from "../telemetry/tracing"
import { emitTelemetry, explicitlySafeTelemetryAttributes, type TelemetryPort } from "../telemetry/telemetry"
import { DEFAULT_RELEASE_GRACE_MS, validateReleaseOptions, reportUnsettled } from "../execution/release"
import { DurableExecutionAuthorityError, resolveRunAuthority, revalidateStoredExecutionAuthority, type ExecutionAuthorityContext, type ExecutionAuthorityRevalidator } from "../security/durableExecutionAuthority"
import { assertTimerDelayWithinLimit } from "../execution/types"
import { assertAuthorityGapCheckInterval, authorityGapCheckDue } from "../execution/authorityGapCheck"
import { WorkflowChildError, planWorkflowChildren, resolveWorkflowChildLimits, buildWorkflowChildResult, isWorkflowChildSignalName, resolveWorkflowChildSettle, settleWorkflowChildren, supportsWorkflowChildren, workflowChildId, workflowChildKeyOfSignalName, type WorkflowChildOptions, type WorkflowChildStartPlan } from "./childWorkflows"
import { BEST_EFFORT_WAIT_MS, waitForBestEffort } from "../resilience/bestEffort"
import { canRetryAfter, computeBackoffDelayMs, DEFAULT_BACKOFF_POLICY, type BackoffPolicy } from "../resilience/backoff"

export const DEFAULT_WORKFLOW_STEP_TIMEOUT_MS = 30_000
export const MAX_WORKFLOW_STEP_TIMEOUT_MS = 300_000
export const MAX_WORKFLOW_CLAIM_LIMIT = 100
export const DEFAULT_WORKFLOW_CANCELLATION_GRACE_MS = 5_000
export const MAX_WORKFLOW_CANCELLATION_GRACE_MS = 60_000

/** The workflow dispatcher's clock is the canonical core TimerClock. */
export type WorkflowDispatcherClock = TimerClock

/**
 * Per-batch outcome counts.
 * - advanced / compensated: a step or compensation step committed its transition
 * - retried: a retry was scheduled with backoff
 * - failed: a failure transition was committed, or the claim could not run
 * - deferred: the claim was handed back without consuming an attempt: this
 *   worker has no definition for the instance's version, or the dispatch was
 *   aborted before the step ran (or the step stopped cooperatively)
 * - stalled: a timed-out step ignored cancellation; the attempt was recorded as
 *   stalled (TIMEOUT) and re-claimable only after one lease duration
 * - leaseLost: the claim was lost to another worker
 */
export interface WorkflowDispatchResult { /** Steps still running after the shutdown deadline and grace, their claims left to lapse. Present only with `releaseSignal`. */ unsettled?: number; claimed: number; advanced: number; compensated: number; retried: number; deferred: number; stalled: number; leaseLost: number; failed: number }

export interface WorkflowDispatchOptions {
  store: WorkflowStore
  registry: WorkflowRegistry
  workerId: string
  claimLimit: number
  leaseDurationMs: number
  /** Retained for compatibility; prefer clock when injecting time. */
  now?: () => Date
  clock?: WorkflowDispatcherClock
  signal?: AbortSignal
  /**
   * The shutdown deadline (docs/spec/execution.md, "Shutdown"). With it, `signal` only stops new work: a claim whose step has
   * not started is handed back at once, and a running step goes on until this signal aborts. The step then has its `signal`
   * aborted and gets `releaseGraceMs` to stop; a step that stopped has its claim released with the attempt returned, and one
   * that finishes inside the grace commits its result. A step still running keeps its claim until the lease lapses.
   */
  releaseSignal?: AbortSignal
  /** See `releaseSignal`. Default DEFAULT_RELEASE_GRACE_MS. */
  releaseGraceMs?: number
  /** Also release the claim of work still running after the grace (default false): see `DispatcherConfig.releaseUnsettled`. */
  releaseUnsettled?: boolean
  /** How long one step may run before it is stopped. */
  stepTimeoutMs?: number
  /** Claims executed concurrently within one batch (1..claimLimit, default 1). */
  concurrency?: number
  /** How long a timed-out step may take to honour cancellation before it is treated as stalled (default 5s). */
  cancellationGraceMs?: number
  /** Source of jitter in [0, 1); injectable for deterministic tests. */
  random?: () => number
  /** Receives a warning when instances without stored authority are waiting. */
  telemetry?: TelemetryPort
  /** Optional tracing: a `xonava.workflow.claim` span per tick and a `xonava.workflow.step` span per claimed instance. */
  tracing?: TracingPort
  /** Optional metrics: step duration per workflow type and outcome. */
  metrics?: MetricsPort
  /**
   * Rechecks an instance's stored authority before each step (and compensation) runs when the authority's policy is
   * `revalidate-on-run`. An instance that requires revalidation with none configured fails closed (AUTHORITY_REVALIDATOR_MISSING).
   */
  authorityRevalidator?: ExecutionAuthorityRevalidator
  /**
   * Opt-in to child workflows (docs/spec/workflow.md, "Child workflows"): a step may return `children`, the dispatcher settles ended
   * children into their parents' signal wait at the start of every tick, and the limits below are enforced atomically by the store.
   * Absent: a step that returns `children` fails closed (`CHILD_WORKFLOWS_DISABLED`) and nothing is started or settled.
   * The store must implement `WorkflowChildStore` (the PostgreSQL, MySQL and D1 stores do); otherwise such a step fails with
   * `CHILD_WORKFLOWS_UNSUPPORTED`.
   */
  childWorkflows?: WorkflowChildOptions
  /** See `DispatcherConfig.authorityGapCheckIntervalMs`: the same check, for instances waiting without a stored execution authority. */
  authorityGapCheckIntervalMs?: number
}



const STEP_RESULT_KINDS = new Set(["next", "wait", "sleep", "complete", "retry", "fail"])

function validateOptions(args: WorkflowDispatchOptions): void {
  if (typeof args.workerId !== "string" || !args.workerId.trim()) throw new WorkflowDefinitionError("Workflow workerId must be non-empty")
  if (!Number.isSafeInteger(args.claimLimit) || args.claimLimit < 1 || args.claimLimit > MAX_WORKFLOW_CLAIM_LIMIT) throw new WorkflowDefinitionError(`Workflow claimLimit must be between 1 and ${MAX_WORKFLOW_CLAIM_LIMIT}`)
  if (!Number.isSafeInteger(args.leaseDurationMs) || args.leaseDurationMs < 3) throw new WorkflowDefinitionError("Workflow leaseDurationMs must be a safe integer of at least 3")
  // The lease drives heartbeat and renewal timers; beyond the platform limit they would fire after ~1ms.
  assertTimerDelayWithinLimit("Workflow leaseDurationMs", args.leaseDurationMs)
  const timeout = args.stepTimeoutMs ?? DEFAULT_WORKFLOW_STEP_TIMEOUT_MS
  if (!Number.isSafeInteger(timeout) || timeout < 1 || timeout > MAX_WORKFLOW_STEP_TIMEOUT_MS) throw new WorkflowDefinitionError(`Workflow stepTimeoutMs must be between 1 and ${MAX_WORKFLOW_STEP_TIMEOUT_MS}`)
  const concurrency = args.concurrency ?? 1
  if (!Number.isSafeInteger(concurrency) || concurrency < 1 || concurrency > args.claimLimit) throw new WorkflowDefinitionError("Workflow concurrency must be between 1 and claimLimit. Fix: set concurrency inside that range, or remove it to claim one at a time.")
  assertAuthorityGapCheckInterval(args.authorityGapCheckIntervalMs, "Workflow authorityGapCheckIntervalMs")
  const grace = args.cancellationGraceMs ?? DEFAULT_WORKFLOW_CANCELLATION_GRACE_MS
  if (!Number.isSafeInteger(grace) || grace < 0 || grace > MAX_WORKFLOW_CANCELLATION_GRACE_MS) throw new WorkflowDefinitionError(`Workflow cancellationGraceMs must be between 0 and ${MAX_WORKFLOW_CANCELLATION_GRACE_MS}`)
  assertTimerDelayWithinLimit("Workflow stepTimeoutMs", timeout)
  assertTimerDelayWithinLimit("Workflow cancellationGraceMs", grace)
  if (args.random !== undefined && typeof args.random !== "function") throw new WorkflowDefinitionError("Workflow random must be a function")
  if (args.signal !== undefined && !(args.signal instanceof AbortSignal)) throw new WorkflowDefinitionError("Workflow signal must be an AbortSignal")
  validateReleaseOptions(args)
  if (args.childWorkflows !== undefined) { resolveWorkflowChildLimits(args.childWorkflows); resolveWorkflowChildSettle(args.childWorkflows) }
  // 0.8.0: the `pinning` option was removed; pinning is the only behaviour. Any value, `false` and `undefined` included, is refused.
  if ("pinning" in args) throw new WorkflowDefinitionError("The dispatchWorkflows pinning option was removed in 0.8.0. Definition pinning is always on: each instance runs on the version stored with it and is never upcast on claim. Fix: remove the option, register every version that still has running instances, or move instances forward with `xonava workflows migrate`.")
}

function validNow(now: () => Date): Date {
  const value = now()
  if (!(value instanceof Date) || !Number.isFinite(value.getTime())) throw new WorkflowStateError("Workflow clock returned an invalid date")
  return new Date(value.getTime())
}

interface LeaseLifecycle {
  readonly lost: Promise<never>
  assertHeld(): Promise<void>
  stop(): Promise<void>
}

function startLeaseLifecycle(args: { store: WorkflowStore; fence: WorkflowFence; leaseDurationMs: number; clock: WorkflowDispatcherClock; controller: AbortController }): LeaseLifecycle {
  let stopped = false
  let leaseLost = false
  let inFlight: Promise<void> | undefined
  let timer: unknown
  let cancelWait: (() => void) | undefined
  let stopPromise: Promise<void> | undefined
  let rejectLost: (error: WorkflowLeaseLostError) => void = () => undefined
  const lost = new Promise<never>((_resolve, reject) => { rejectLost = reject })
  // Always attach an observer, including when a step completes before loss.
  void lost.catch(() => undefined)
  const lose = (): WorkflowLeaseLostError => {
    const error = new WorkflowLeaseLostError()
    if (!leaseLost) {
      leaseLost = true
      args.controller.abort(error)
      rejectLost(error)
    }
    return error
  }
  const assertHeld = (): Promise<void> => {
    if (leaseLost) return Promise.reject(new WorkflowLeaseLostError())
    // Once the claim is finished (committed, abandoned, or the dispatcher
    // returned), step code that is still running must not pass the fence or
    // keep the lease alive.
    if (stopped) return Promise.reject(new WorkflowLeaseLostError("Workflow claim is no longer active"))
    if (inFlight) return inFlight
    const operation = (async (): Promise<void> => {
      let timeout: unknown
      try {
        const renewal = args.store.renewLease(args.fence, args.leaseDurationMs)
        const renewalTimeout = new Promise<never>((_resolve, reject) => {
          timeout = args.clock.setTimeout(() => reject(new WorkflowLeaseLostError("Workflow lease renewal timed out")), Math.max(1, Math.floor(args.leaseDurationMs / 2)))
        })
        if (!await Promise.race([renewal, renewalTimeout])) throw lose()
      } catch (error) {
        if (!leaseLost) lose()
        throw error instanceof WorkflowLeaseLostError ? error : new WorkflowLeaseLostError()
      } finally {
        if (timeout !== undefined) args.clock.clearTimeout(timeout)
      }
    })()
    const tracked: Promise<void> = operation.then(
      () => { if (inFlight === tracked) inFlight = undefined },
      (error: unknown) => { if (inFlight === tracked) inFlight = undefined; throw error },
    )
    inFlight = tracked
    return tracked
  }
  const wait = (): Promise<boolean> => new Promise((resolve) => {
    let settled = false
    const finish = (elapsed: boolean): void => {
      if (settled) return
      settled = true
      timer = undefined
      cancelWait = undefined
      resolve(elapsed)
    }
    timer = args.clock.setTimeout(() => finish(true), Math.max(1, Math.floor(args.leaseDurationMs / 3)))
    cancelWait = () => { if (timer !== undefined) args.clock.clearTimeout(timer); finish(false) }
  })
  const loop = (async (): Promise<void> => {
    while (!stopped && !leaseLost) {
      if (!await wait() || stopped) return
      try { await assertHeld() } catch { return }
    }
  })()
  return {
    lost,
    assertHeld,
    stop: () => {
      if (stopPromise) return stopPromise
      stopped = true
      cancelWait?.()
      stopPromise = loop.then(() => inFlight).then(() => undefined, () => undefined)
      return stopPromise
    },
  }
}

type ClaimOutcome = "advanced" | "compensated" | "retried" | "deferred" | "stalled" | "failed" | "lease-lost" | "unsettled"

/** Errors that may succeed on another attempt: framework-retryable errors and errors tagged `kind: "retryable"`. */
function isRetryableError(error: unknown): boolean {
  if (!error || typeof error !== "object") return false
  const candidate = error as { retryable?: unknown; kind?: unknown }
  return candidate.retryable === true || candidate.kind === "retryable"
}

function errorCode(error: unknown, fallback: string): string {
  const code = error && typeof error === "object" ? (error as { code?: unknown }).code : undefined
  return typeof code === "string" ? code : fallback
}

function isValidSignal(value: unknown, instanceId: string, name: string, id?: string): value is WorkflowSignal {
  if (!value || typeof value !== "object") return false
  const signal = value as Partial<WorkflowSignal>
  return signal.instanceId === instanceId && signal.name === name && typeof signal.id === "string" && (id === undefined || signal.id === id) &&
    !!signal.payload && typeof signal.payload === "object" && !Array.isArray(signal.payload) &&
    signal.deliveredAt instanceof Date && Number.isFinite(signal.deliveredAt.getTime())
}

function isStepResult(value: unknown): value is WorkflowStepResult {
  return !!value && typeof value === "object" && STEP_RESULT_KINDS.has(String((value as { kind?: unknown }).kind))
}

/** Waits up to `ms` for work to settle without leaving timers behind. */
function waitForSettlement(work: Promise<unknown>, isSettled: () => boolean, ms: number, clock: WorkflowDispatcherClock): Promise<boolean> {
  if (isSettled()) return Promise.resolve(true)
  if (ms === 0) return Promise.resolve(false)
  return new Promise((resolve) => {
    let done = false
    const finish = (settled: boolean): void => {
      if (done) return
      done = true
      clock.clearTimeout(handle)
      resolve(settled)
    }
    const handle = clock.setTimeout(() => finish(isSettled()), ms)
    work.then(() => finish(true), () => finish(true))
  })
}

/**
 * Hands back a claim whose step never started because the dispatch is shutting
 * down, returning the attempt counted at claim time. Best effort: if the write
 * fails the lease simply lapses.
 */
async function releaseUnstartedClaim(store: WorkflowStore, instance: WorkflowInstance, fence: WorkflowFence, now: () => Date): Promise<ClaimOutcome> {
  try {
    return await store.commit(fence, releaseWorkflowClaim(instance, validNow(now))) ? "deferred" : "lease-lost"
  } catch {
    return "failed"
  }
}

async function runClaim(args: WorkflowDispatchOptions, instance: WorkflowInstance, fence: WorkflowFence, clock: WorkflowDispatcherClock, now: () => Date, stepTrace?: TraceContext): Promise<ClaimOutcome> {
  const controller = new AbortController()
  // The signal that interrupts a running step. With a releaseSignal, the stop signal only keeps unstarted steps from starting.
  const parent = args.releaseSignal ?? args.signal
  const onParentAbort = (): void => controller.abort(parent?.reason)
  if (parent?.aborted || args.signal?.aborted) return releaseUnstartedClaim(args.store, instance, fence, now)
  parent?.addEventListener("abort", onParentAbort, { once: true })
  const timeoutMs = args.stepTimeoutMs ?? DEFAULT_WORKFLOW_STEP_TIMEOUT_MS
  const graceMs = args.cancellationGraceMs ?? DEFAULT_WORKFLOW_CANCELLATION_GRACE_MS
  let timedOut = false
  let timeout: unknown
  const cancellation = new Promise<never>((_resolve, reject) => {
    controller.signal.addEventListener("abort", () => reject(controller.signal.reason), { once: true })
    timeout = clock.setTimeout(() => { timedOut = true; controller.abort(new TimeoutError("Workflow step deadline exceeded")) }, timeoutMs)
  })
  void cancellation.catch(() => undefined)
  const lifecycle = startLeaseLifecycle({ store: args.store, fence, leaseDurationMs: args.leaseDurationMs, clock, controller })
  // Step work is bounded by the deadline, cancellation, and lease loss.
  const bounded = <T>(operation: Promise<T>): Promise<T> => Promise.race([operation, cancellation, lifecycle.lost])
  // Durable transitions are bounded by lease loss only: a step that finished
  // must still be able to commit even if its deadline fires meanwhile.
  const fenced = <T>(operation: Promise<T>): Promise<T> => Promise.race([operation, lifecycle.lost])

  let commitAttempted = false
  const commit = async (next: WorkflowInstance, outcome: ClaimOutcome, children: readonly WorkflowChildStartPlan[] = []): Promise<ClaimOutcome> => {
    await fenced(lifecycle.assertHeld())
    commitAttempted = true
    // Children start in the parent's own commit: one transaction, one fence. `commit` itself never starts a child.
    const committed = children.length === 0 ? args.store.commit(fence, next) : (args.store as WorkflowStore & WorkflowChildStore).commitWithChildren(fence, next, children)
    return await fenced(committed) ? outcome : "lease-lost"
  }
  // The authority the running step resolved from the instance's stored column: the only parent authority a child can be derived from.
  let parentAuthority: ExecutionAuthorityContext | undefined

  const phase: "execute" | "compensate" = instance.status === "compensating" ? "compensate" : "execute"
  const stepName = phase === "compensate" ? instance.compensationStack.at(-1) ?? "" : instance.currentStep
  const attempt = Math.max(1, instance.stepAttempt)
  let policy: BackoffPolicy = DEFAULT_BACKOFF_POLICY
  let step: WorkflowStepDefinition | undefined
  let work: Promise<unknown> | undefined
  let workSettled = false
  let workOutcome: { readonly ok: true; readonly value: unknown } | { readonly ok: false } | undefined
  // The instance the step's transition is applied to: carries the variables decoded by its pinned definition.
  let current: WorkflowInstance = instance

  const failOrRetry = async (retryable: boolean, code: string, message: unknown): Promise<ClaimOutcome> => {
    const at = validNow(now)
    if (retryable && canRetryAfter(policy, attempt)) {
      const wakeAt = new Date(at.getTime() + computeBackoffDelayMs(policy, attempt, args.random))
      return commit(scheduleWorkflowRetry(instance, wakeAt, at), "retried")
    }
    const failure = createWorkflowFailure({ code: retryable ? "RETRY_EXHAUSTED" : code, message: retryable ? `${code}: ${typeof message === "string" ? message : message instanceof Error ? message.message : "retry exhausted"}` : message, step: stepName, phase, attempt, at })
    return commit(phase === "compensate" ? failCompensation(instance, failure, at) : failWorkflowStep(instance, failure, at), "failed")
  }

  const finish = async (result: unknown): Promise<ClaimOutcome> => {
    if (phase === "compensate") return await commit(completeCompensation(instance, validNow(now)), "compensated")
    if (!isStepResult(result)) return await failOrRetry(false, "INVALID_STEP_RESULT", "Workflow step returned an invalid result")
    if (result.kind === "retry") return await failOrRetry(true, "STEP_RETRY", result.error)
    if (result.kind === "fail") return await failOrRetry(false, "STEP_FAILED", result.error)
    // Step output was produced against the variables decoded by the instance's pinned definition; the version is unchanged.
    let next: WorkflowInstance
    try { next = applyWorkflowStep(current, result, validNow(now)) } catch (error) {
      // A result with an impossible shape (e.g. a sleep without a wake time) is a step bug, not a lost lease.
      if (error instanceof WorkflowStateError) return await failOrRetry(false, "INVALID_STEP_RESULT", error.message)
      throw error
    }
    const requested = (result as { children?: readonly WorkflowChildStart[] }).children
    if (requested === undefined) {
      try { return await commit(next, "advanced") } catch (error) {
        // A parent that would complete with children still running fails closed (and its failing commit cancels them), instead of leaving work nothing waits for.
        if (error instanceof WorkflowChildError && error.childCode === "CHILD_LIVE_AT_COMPLETION") return await failOrRetry(false, error.childCode, error.message)
        throw error
      }
    }
    return await startChildren(next, requested)
  }

  const startChildren = async (next: WorkflowInstance, requested: readonly WorkflowChildStart[]): Promise<ClaimOutcome> => {
    if (args.childWorkflows === undefined) return await failOrRetry(false, "CHILD_WORKFLOWS_DISABLED", "Child workflows are not enabled on this dispatcher")
    const store = args.store
    if (!supportsWorkflowChildren(store) || parentAuthority === undefined) return await failOrRetry(false, "CHILD_WORKFLOWS_UNSUPPORTED", "The workflow store does not support child workflows")
    let plans: readonly WorkflowChildStartPlan[]
    try {
      plans = planWorkflowChildren({ parent: instance, parentAuthority: parentAuthority.authority, children: requested, limits: resolveWorkflowChildLimits(args.childWorkflows), definition: (type, version) => args.registry.get(type, version), now: validNow(now), ...(stepTrace !== undefined ? { traceContext: stepTrace } : {}) })
    } catch (error) {
      if (error instanceof WorkflowStateError) return await failOrRetry(false, "INVALID_STEP_RESULT", error.message)
      throw error
    }
    try { return await commit(next, "advanced", plans) } catch (error) {
      // A refused start (limit, duplicate key) rolled the whole commit back, so the claim is intact: the step fails, with no child.
      if (error instanceof WorkflowChildError) return await failOrRetry(false, error.childCode, error.message)
      throw error
    }
  }

  try {
    await bounded(lifecycle.assertHeld())
    let definition: WorkflowDefinition
    let variables: Readonly<Record<string, unknown>>
    try {
      // Pinned: the target is the instance's own version, so decode never upcasts and never selects another definition (0.8.0).
      ({ definition, variables } = args.registry.decode(instance.workflowType, instance.workflowVersion, instance.variables, instance.workflowVersion))
    } catch (error) {
      if (error instanceof WorkflowVersionError) {
        // This worker does not know this definition version (for example during
        // a rolling deploy). Hand the instance back without consuming an attempt.
        // Deferral is unbounded by design, so it is reported every time: an instance whose version no worker can ever
        // read would otherwise be re-claimed once per lease forever without a trace.
        const at = validNow(now)
        if (args.telemetry) emitTelemetry(args.telemetry, { name: "workflow.dispatch.version_deferred", severity: "warn", timestamp: at, attributes: explicitlySafeTelemetryAttributes({ component: "workflow", workflowVersion: instance.workflowVersion }) })
        const deferred = { ...instance, stepAttempt: Math.max(0, instance.stepAttempt - 1) }
        return await commit(scheduleWorkflowRetry(deferred, new Date(at.getTime() + args.leaseDurationMs), at), "deferred")
      }
      return await failOrRetry(false, "DECODE_FAILED", error)
    }
    // The run context comes only from the instance's stored authority; none, another scope, or a definition version it may not
    // run under fails the step closed, with the authority error code, before any step code runs.
    let runAuthority: ExecutionAuthorityContext
    try {
      runAuthority = resolveRunAuthority({
        stored: instance.authority,
        recordScope: instance.executionScope,
        runDefinitionVersion: definition.version,
      })
      parentAuthority = runAuthority
      await bounded(revalidateStoredExecutionAuthority(runAuthority, { kind: "workflow", id: instance.id, type: instance.workflowType, version: instance.workflowVersion }, args.authorityRevalidator, controller.signal))
    } catch (error) {
      // "Could not revalidate" is retried within the step's retry policy; every other authority failure is permanent.
      if (error instanceof DurableExecutionAuthorityError) {
        if (error.kind === "retryable") {
          // The retry is governed by the step's own policy, which is otherwise resolved only after this point.
          const pending = Object.hasOwn(definition.steps, stepName) ? definition.steps[stepName] : undefined
          if (pending) policy = (phase === "compensate" ? pending.compensationRetry : pending.retry) ?? DEFAULT_BACKOFF_POLICY
        }
        return await failOrRetry(error.kind === "retryable", error.code, error.message)
      }
      throw error
    }
    current = { ...instance, variables }
    // Own properties only: a step named "constructor" or "__proto__" must not resolve to something inherited from Object.prototype.
    step = Object.hasOwn(definition.steps, stepName) ? definition.steps[stepName] : undefined
    if (!step || (phase === "compensate" && typeof step.compensate !== "function")) {
      return await failOrRetry(false, "STEP_NOT_DEFINED", `Workflow ${phase === "compensate" ? "compensation " : ""}step is not defined: ${stepName}`)
    }
    policy = (phase === "compensate" ? step.compensationRetry : step.retry) ?? DEFAULT_BACKOFF_POLICY
    if (attempt > policy.maxAttempts) {
      // Crashed, hung, or stalled attempts are counted by the store at claim
      // time, so a poison step terminates here instead of looping forever.
      return await failOrRetry(false, "ATTEMPTS_EXHAUSTED", `Attempt ${attempt} exceeds maxAttempts ${policy.maxAttempts}`)
    }
    if (phase === "execute" && step.idempotent !== true && isStalledWorkflowAttempt(instance)) {
      // A previous attempt timed out and may have performed its external
      // effect: only idempotent steps are re-run after a timeout.
      return await failOrRetry(false, "TIMEOUT", "Workflow step deadline exceeded")
    }
    let signal: WorkflowSignal | undefined
    if (phase === "execute" && instance.waitingSignal !== null) {
      const waitingSignal = instance.waitingSignal
      const resumeId = instance.resumeSignalId
      if (typeof resumeId === "string" && typeof args.store.getSignalById === "function") {
        // The step receives exactly the receipt that resumed it, never a later receipt of the same name.
        const delivered = await bounded(args.store.getSignalById(instance.id, resumeId, { signal: controller.signal }))
        if (isValidSignal(delivered, instance.id, waitingSignal, resumeId)) signal = delivered
      } else if (typeof args.store.getSignal === "function") {
        // Stores without per-receipt lookup (or instances resumed before resumeSignalId existed): latest receipt by name.
        const delivered = await bounded(args.store.getSignal(instance.id, waitingSignal, { signal: controller.signal }))
        if (isValidSignal(delivered, instance.id, waitingSignal)) signal = delivered
      }
    }
    let childResult: WorkflowChildResult | undefined
    if (signal !== undefined && isWorkflowChildSignalName(signal.name)) {
      // Resumed by a child's result: build it from the child's own row and check the link, or fail closed (a forged or foreign receipt).
      const key = workflowChildKeyOfSignalName(signal.name)
      const child = key === null ? null : await bounded(args.store.get(workflowChildId(instance.id, key), { signal: controller.signal }))
      childResult = buildWorkflowChildResult(instance, signal, child) ?? undefined
      if (childResult === undefined) return await failOrRetry(false, "CHILD_RESULT_INVALID", "The child workflow result does not match a child of this workflow")
    }
    const context = createWorkflowContext({
      instanceId: instance.id, executionScope: instance.executionScope, authority: runAuthority, attempt, variables,
      ...(stepTrace !== undefined ? { traceContext: stepTrace } : {}),
      ...(signal !== undefined ? { signal } : {}),
      ...(childResult !== undefined ? { childResult } : {}),
      datasource: step.datasource, executionSignal: controller.signal, deadline: validNow(now).getTime() + timeoutMs, assertLease: lifecycle.assertHeld,
    })
    const running = step
    work = phase === "compensate"
      ? Promise.resolve().then(() => running.compensate!(context))
      : Promise.resolve().then(() => running.execute(context))
    work.then((value) => { workSettled = true; workOutcome = { ok: true, value } }, () => { workSettled = true; workOutcome = { ok: false } })
    return await finish(await bounded(work))
  } catch (error) {
    if (error instanceof WorkflowLeaseLostError) return "lease-lost"
    if (commitAttempted) return "failed"
    try {
      if (timedOut) {
        const settled = work === undefined || await waitForSettlement(work, () => workSettled, graceMs, clock)
        // Never record a failure (and start compensating) while the step may
        // still be running. Record the stalled attempt and hold the instance
        // for one lease duration; the next claim counts the attempt and fails
        // a non-idempotent step with TIMEOUT instead of re-running it.
        if (!settled) {
          const at = validNow(now)
          const failure = createWorkflowFailure({ code: "TIMEOUT", message: "Workflow step deadline exceeded and the step ignored cancellation", step: stepName, phase, attempt, at })
          return await commit(markWorkflowAttemptStalled(instance, failure, new Date(at.getTime() + args.leaseDurationMs), at), "stalled")
        }
        // A deadline that expired before the step was even started (slow lease renewal or signal read) cannot have
        // produced an external effect, so it is always safe to retry, idempotent or not.
        const retryable = work === undefined || step?.idempotent === true || phase === "compensate"
        return await failOrRetry(retryable, "TIMEOUT", "Workflow step deadline exceeded")
      }
      if (parent?.aborted) {
        // Shutdown never records a failure for work it interrupted. A step that
        // never started, or that stopped cooperatively, gives its attempt back;
        // a step that finishes within the grace period commits its result; a
        // step still running after the grace period keeps its lease until it
        // lapses (the stopped lifecycle fences any further effects).
        if (work === undefined) return await commit(releaseWorkflowClaim(instance, validNow(now)), "deferred")
        if (args.releaseSignal === undefined) {
          if (!await waitForSettlement(work, () => workSettled, graceMs, clock)) return "failed"
          return workOutcome?.ok === true ? await finish(workOutcome.value) : await commit(releaseWorkflowClaim(instance, validNow(now)), "deferred")
        }
        // At the shutdown deadline only a step that has settled gives up its claim: releasing a running one would start it
        // elsewhere beside itself, so unless asked to, leave that claim to lapse (the lifecycle stops renewing it). A
        // result saying it failed or must retry is the interruption, not an attempt, so it is not recorded.
        const settled = await waitForSettlement(work, () => workSettled, args.releaseGraceMs ?? DEFAULT_RELEASE_GRACE_MS, clock)
        if (!settled && args.releaseUnsettled !== true) {
          reportUnsettled(args.releaseSignal, { kind: "workflow", id: instance.id, type: instance.workflowType })
          return "unsettled"
        }
        const done = workOutcome?.ok === true && (phase === "compensate" || (isStepResult(workOutcome.value) && workOutcome.value.kind !== "retry" && workOutcome.value.kind !== "fail"))
        return done ? await finish((workOutcome as { readonly value: unknown }).value) : await commit(releaseWorkflowClaim(instance, validNow(now)), "deferred")
      }
      if (controller.signal.aborted) return "failed"
      // Compensation is must-complete work: every compensation error is retried
      // under its policy before the instance stops in compensation_failed.
      // "CANCELLED" as a failure code means the workflow itself was cancelled and decides its terminal outcome. A step
      // that merely threw an error carrying that code (a cancelled inner call) has failed, not cancelled the workflow.
      const code = errorCode(error, "STEP_ERROR")
      return await failOrRetry(phase === "compensate" || isRetryableError(error), code === "CANCELLED" ? "STEP_CANCELLED" : code, error)
    } catch (commitError) {
      return commitError instanceof WorkflowLeaseLostError ? "lease-lost" : "failed"
    }
  } finally {
    if (timeout !== undefined) clock.clearTimeout(timeout)
    parent?.removeEventListener("abort", onParentAbort)
    await lifecycle.stop()
  }
}

export async function dispatchWorkflows(args: WorkflowDispatchOptions): Promise<WorkflowDispatchResult> {
  validateOptions(args)
  const clock = args.clock ?? systemClock
  const now = args.now ?? (() => clock.now())
  const result: WorkflowDispatchResult = { claimed: 0, advanced: 0, compensated: 0, retried: 0, deferred: 0, stalled: 0, leaseLost: 0, failed: 0 }
  if (args.releaseSignal !== undefined) result.unsettled = 0
  if (args.signal?.aborted || args.releaseSignal?.aborted) return result
  // Instances without a stored authority are never claimed: they wait, untouched, instead of failing, and are counted and reported.
  // The stop signal gates new work: claiming and counting fail before their I/O once it fires. A claim that is already held is
  // still handed back below (a deliberate, documented post-abort call), so no attempt is lost to a shutdown.
  const gated = guardStop(args.store, WORKFLOW_STORE_IO, args.releaseSignal ?? args.signal, clock)
  // Ended children are settled first, so a parent a child just resumed is claimed in this same tick. A settle failure never blocks dispatch.
  if (args.childWorkflows !== undefined && supportsWorkflowChildren(args.store)) {
    await settleWorkflowChildren(args.store, { ...resolveWorkflowChildSettle(args.childWorkflows), now: validNow(now) }).catch((error: unknown) => {
      if (args.telemetry) emitTelemetry(args.telemetry, { name: "workflow.dispatch.child_settle_failed", severity: "warn", timestamp: validNow(now), attributes: explicitlySafeTelemetryAttributes({ component: "workflow", errorName: error instanceof Error ? error.name : "unknown" }) })
    })
  }
  const claimSpan = startSpan(args.tracing, SPAN_NAMES.workflowClaim, { kind: "internal" })
  let claims: Awaited<ReturnType<WorkflowStore["claimDue"]>>
  try {
    claims = await gated.claimDue({ workerId: args.workerId, limit: args.claimLimit, leaseDurationMs: args.leaseDurationMs, now: validNow(now), requireAuthority: true })
  } catch (error) {
    endSpanError(claimSpan, error)
    throw error
  }
  endSpanOk(claimSpan)
  if (typeof gated.countWithoutAuthority === "function" && authorityGapCheckDue(args.store, args.workerId, validNow(now), args.authorityGapCheckIntervalMs)) {
    // A failed count is reported, not read as "nothing is waiting".
    // Nor does it hold the claimed instances back for longer than their leases allow.
    const waiting = await waitForBestEffort(gated.countWithoutAuthority(), Math.min(BEST_EFFORT_WAIT_MS, args.leaseDurationMs / 3)).catch((error: unknown) => {
      if (args.telemetry) emitTelemetry(args.telemetry, { name: "workflow.dispatch.authority_count_failed", severity: "warn", timestamp: validNow(now), attributes: explicitlySafeTelemetryAttributes({ component: "workflow", errorName: error instanceof Error ? error.name : "unknown" }) })
      return 0
    })
    if (waiting > 0 && args.telemetry) emitTelemetry(args.telemetry, { name: "workflow.dispatch.instances_without_authority", severity: "warn", timestamp: validNow(now), attributes: explicitlySafeTelemetryAttributes({ component: "workflow", waiting }) })
  }
  if (!Array.isArray(claims) || claims.length > args.claimLimit) throw new WorkflowStateError("Workflow store returned an invalid claim batch")
  result.claimed = claims.length
  let next = 0
  const worker = async (): Promise<void> => {
    // Every claim is processed: once the batch is aborted, the remaining claims
    // are handed back (attempt returned) instead of left to lease expiry.
    while (next < claims.length) {
      const claim = claims[next++]!
      const instance = claim.instance
      const fence: WorkflowFence = { instanceId: instance.id, revision: instance.revision, fence: claim.fence }
      let outcome: ClaimOutcome
      const startedIn = parseTraceContext(instance.traceContext)
      const stepSpan = startSpan(args.tracing, SPAN_NAMES.workflowStep, { kind: "internal", ...(startedIn !== undefined ? { parent: startedIn } : {}), attributes: { [SPAN_ATTRIBUTES.workflowType]: String(instance.workflowType), [SPAN_ATTRIBUTES.workflowVersion]: instance.workflowVersion } })
      const stepTrace = args.tracing === undefined ? undefined : injectTraceContext(args.tracing, stepSpan)
      const elapsed = args.metrics === undefined ? undefined : startTimer()
      try { outcome = await runClaim(args, instance, fence, clock, now, stepTrace) } catch (error) {
        endSpanError(stepSpan, error)
        // Counted as failed, and reported: a bare count hides what went wrong.
        outcome = "failed"
        if (args.telemetry) emitTelemetry(args.telemetry, { name: "workflow.dispatch.claim_failed", severity: "error", timestamp: validNow(now), attributes: explicitlySafeTelemetryAttributes({ component: "workflow", errorName: error instanceof Error ? error.name : "unknown" }) })
      }
      if (elapsed !== undefined) recordMetric(args.metrics, METRIC_NAMES.workflowStepDuration, elapsed(), { [METRIC_LABELS.workflowType]: String(instance.workflowType), [METRIC_LABELS.outcome]: outcome })
      if (outcome === "advanced" || outcome === "compensated") endSpanOk(stepSpan)
      else endSpanFailed(stepSpan, { code: `WORKFLOW_${outcome.toUpperCase().replace("-", "_")}`, className: "WorkflowOutcome" })
      if (outcome === "advanced") result.advanced++
      else if (outcome === "compensated") result.compensated++
      else if (outcome === "retried") result.retried++
      else if (outcome === "deferred") result.deferred++
      else if (outcome === "stalled") result.stalled++
      else if (outcome === "lease-lost") result.leaseLost++
      else if (outcome === "unsettled") result.unsettled = (result.unsettled ?? 0) + 1
      else result.failed++
    }
  }
  const concurrency = Math.min(args.concurrency ?? 1, Math.max(1, claims.length))
  await Promise.all(Array.from({ length: concurrency }, () => worker()))
  return result
}
