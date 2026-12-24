import type { FencingToken } from "../domain/fencing"
import type { ExecutionScope } from "../domain/executionScope"
import type { DurableExecutionAuthorityV1, ExecutionAuthorityContext } from "../security/durableExecutionAuthority"
import type { BackoffPolicy } from "../resilience/backoff"

/**
 * `compensation_failed` is terminal: compensation exhausted its retry policy
 * and the instance needs manual intervention. It is never claimed again.
 */
export type WorkflowStatus = "pending" | "running" | "waiting" | "compensating" | "succeeded" | "failed" | "cancelled" | "compensation_failed"
export type WorkflowTerminalOutcome = "succeeded" | "failed" | "cancelled"

/** Bounded, sanitized description of the failure that drove a workflow to compensate or fail. */
export interface WorkflowFailure {
  /** Stable machine code, e.g. STEP_FAILED, RETRY_EXHAUSTED, ATTEMPTS_EXHAUSTED, TIMEOUT, or an error code. */
  readonly code: string
  /** Sanitized message (PII patterns redacted, at most 512 characters). */
  readonly message: string
  readonly step: string
  readonly phase: "execute" | "compensate"
  readonly attempt: number
  readonly at: Date
}

export interface WorkflowInstance {
  readonly id: string
  readonly workflowType: string
  readonly workflowVersion: number
  readonly executionScope: ExecutionScope
  readonly status: WorkflowStatus
  readonly currentStep: string
  readonly variables: Readonly<Record<string, unknown>>
  /**
   * Attempts started for the current step (or current compensation step).
   * Stores increment it atomically when they claim the instance, so crashed,
   * hung, and timed-out attempts are counted too. Core resets it to 0 when
   * the workflow moves to a new step or compensation step.
   */
  readonly stepAttempt: number
  readonly compensationStack: readonly string[]
  readonly waitingSignal: string | null
  /**
   * Id of the signal receipt that resumed the current step, set when a receipt is consumed (by a delivery that
   * wakes the instance, or by the commit of a `wait` that finds a buffered receipt) and cleared by the next
   * forward, failure, or cancellation transition. Retries, stalls, and released claims keep it, so every attempt
   * of the resumed step receives the same signal. Absent/null: not resumed by a signal. Stores without the
   * column omit it (see docs/spec/workflow.md, "Signals").
   */
  readonly resumeSignalId?: string | null
  readonly wakeAt: Date | null
  readonly outcome: WorkflowTerminalOutcome | null
  readonly revision: number
  /** Most recent failure; null/absent when none. Stores without the column omit it. */
  readonly failure?: WorkflowFailure | null
  /**
   * The authority captured when the instance was started: the only source of the identity its steps run as. Null or absent for
   * an instance started before 0.4.3 or without one: it fails closed and is never run.
   */
  readonly authority?: DurableExecutionAuthorityV1 | null | undefined
  /** The W3C trace context captured at start. Absent for an untraced start, or for a store without the column. */
  readonly traceContext?: import("../telemetry/tracing").TraceContext | undefined
  /**
   * Child workflows (docs/spec/workflow.md, "Child workflows"). A child carries the id of the parent whose fenced commit started it
   * (`parentId`), the key that step gave it (`childKey`), and its depth below a root instance (`depth`, 0 for a root). Only core
   * sets them, through `WorkflowChildStore.commitWithChildren`; `StartWorkflowInput` has no such field. Stores without the columns
   * omit all three (a root instance).
   */
  readonly parentId?: string | null
  readonly childKey?: string | null
  readonly depth?: number
  readonly leaseOwner: string | null
  readonly claimToken: string | null
  readonly leaseExpiresAt: Date | null
  readonly createdAt: Date
  readonly updatedAt: Date
}

/** A claimed instance and the fence (resource `workflow:<id>`) the store created for the claim. */
export interface WorkflowClaim { readonly instance: WorkflowInstance; readonly fence: FencingToken }
/**
 * A signal receipt. Receipts are durable; each is consumed at most once (docs/spec/workflow.md, "Signals").
 * Whether a receipt is pending or consumed is store state and is not part of the value handed to steps.
 */
export interface WorkflowSignal { readonly id: string; readonly instanceId: string; readonly name: string; readonly payload: Readonly<Record<string, unknown>>; readonly deliveredAt: Date }
export interface WorkflowTimer { readonly instanceId: string; readonly wakeAt: Date }

/**
 * A child workflow a step asks core to start in the same transaction as the step's own transition (docs/spec/workflow.md,
 * "Child workflows"). It names only what to run: the child's scope, authority, parent link and id are decided by core from the
 * parent's stored state, and any other property makes the result malformed.
 */
export interface WorkflowChildStart {
  /** Unique among this parent's children (`[A-Za-z0-9][A-Za-z0-9._-]*`, at most 64 characters). Also names the result signal (`workflowChildSignalName`). */
  readonly key: string
  readonly workflowType: string
  /** The registered definition version the child starts on. There is no implicit "latest". */
  readonly workflowVersion: number
  readonly variables: Readonly<Record<string, unknown>>
}

export type WorkflowChildOutcome = "succeeded" | "failed" | "cancelled"

/**
 * What the parent's resumed step receives when a child ended: read by core from the child's own durable row (never from the
 * signal payload), after checking that the child belongs to this parent.
 */
export interface WorkflowChildResult {
  readonly key: string
  readonly childId: string
  readonly outcome: WorkflowChildOutcome
  /** The child's final variables. */
  readonly variables: Readonly<Record<string, unknown>>
  /** The child's failure record (a failed or cancelled child); null for a succeeded one. */
  readonly failure: WorkflowFailure | null
}

export type WorkflowStepResult =
  | { readonly kind: "next"; readonly step: string; readonly variables?: Readonly<Record<string, unknown>>; readonly compensation?: string; readonly children?: readonly WorkflowChildStart[] }
  | { readonly kind: "wait"; readonly signal: string; readonly variables?: Readonly<Record<string, unknown>>; readonly children?: readonly WorkflowChildStart[] }
  | { readonly kind: "sleep"; readonly wakeAt: Date; readonly variables?: Readonly<Record<string, unknown>>; readonly children?: readonly WorkflowChildStart[] }
  | { readonly kind: "complete"; readonly variables?: Readonly<Record<string, unknown>> }
  | { readonly kind: "retry"; readonly error: string }
  | { readonly kind: "fail"; readonly error: string }

export interface WorkflowStepContext {
  readonly instanceId: string
  readonly executionScope: ExecutionScope
  /** The authority this step runs under, derived only from the instance's stored authority. */
  readonly authority: ExecutionAuthorityContext
  /** The context of this step's span when tracing is configured: pass it to `createOperationContext` as `traceParent`, or to a new job. */
  readonly traceContext?: import("../telemetry/tracing").TraceContext
  readonly attempt: number
  readonly variables: Readonly<Record<string, unknown>>
  /**
   * The signal receipt that resumed this step (the consumed receipt named by `resumeSignalId`), when the store can
   * look receipts up. Absent when the step was not resumed by a signal.
   */
  readonly signal?: WorkflowSignal
  /** The result of the child workflow that resumed this step (see `WorkflowChildResult`). Absent when no child resumed it. */
  readonly childResult?: WorkflowChildResult
  /** Cooperative lifecycle signal. Steps must stop external activity when aborted. */
  readonly executionSignal: AbortSignal
  /** Absolute Unix-millisecond execution deadline. */
  readonly deadline: number
  /** Re-fences immediately before an external effect. */
  readonly assertLease: () => Promise<void>
  /** A workflow step may write one datasource only. Cross-datasource work is sequenced as separate steps. */
  readonly datasource: string
}

export interface WorkflowStepDefinition {
  readonly name: string
  readonly datasource: string
  /**
   * Retry policy for `retry` results and retryable errors. Defaults to
   * DEFAULT_BACKOFF_POLICY. Non-retryable errors fail the step immediately.
   */
  readonly retry?: BackoffPolicy
  /**
   * Declares that re-running `execute` after a timeout is safe. Only
   * idempotent steps are retried after a timeout, because a timed-out step
   * may already have performed its external effect.
   */
  readonly idempotent?: boolean
  /** Retry policy for `compensate`. Defaults to DEFAULT_BACKOFF_POLICY. */
  readonly compensationRetry?: BackoffPolicy
  execute(context: WorkflowStepContext): Promise<WorkflowStepResult>
  compensate?(context: WorkflowStepContext): Promise<void>
}

export interface WorkflowDefinition {
  readonly type: string
  readonly version: number
  readonly initialStep: string
  readonly steps: Readonly<Record<string, WorkflowStepDefinition>>
  decodeVariables(value: unknown): Readonly<Record<string, unknown>>
}

export interface WorkflowUpcaster { readonly type: string; readonly from: number; readonly to: number; upcast(value: unknown): unknown }
