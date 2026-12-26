import { METRIC_LABELS, METRIC_NAMES, recordMetric, type MetricsPort } from "../../telemetry/metrics"
import { guardStop } from "../../operation/ioGuard"
import { INBOX_IO, OUTBOX_STORE_IO } from "../../operation/ioPorts"
import { CancelledError, ConfigurationError, FrameworkCoreError, StaleClaimError, TimeoutError } from "../../domain/errors"
import { abortSignalError } from "../../resilience/abortSignal"
import { DEFAULT_RELEASE_GRACE_MS, validateReleaseOptions, settledWithin, reportUnsettled } from "../../execution/release"
import { canRetryAfter, computeBackoffDelayMs, DEFAULT_BACKOFF_POLICY, type BackoffPolicy } from "../../resilience/backoff"
import type { EventEnvelope } from "../eventEnvelope"
import type { OutboxSealVerifier } from "./outboxSeal"
import type { ConsumerDefinition } from "../consumerDefinition"
import type { InboxKey, InboxPort, InboxRecord } from "./inbox"
import type { EventPublisher, OutboxDeliveryKey, OutboxDeliveryRecord, OutboxStore } from "./outboxStore"
import { SPAN_ATTRIBUTES, SPAN_NAMES, endSpanFailed, endSpanOk, endSpanError, guardTracing, startSpan, type TracingPort, type SpanHandle } from "../../telemetry/tracing"
import { MAX_DELIVERY_LEASE_MS, MAX_DELIVERY_RETRY_DELAY_MS, inboxClaimFence, normalizeDeliveryFailureCode, outboxClaimFence } from "./delivery"

/**
 * Reference runners for one outbox message and one inbox message. They own
 * the protocol (claim, bounded work, fenced transition, failure
 * classification); stores own persistence and atomicity. A relay or consumer
 * loop calls them per message with whatever concurrency it chooses.
 *
 * Delivery is at-least-once: a publish whose acknowledgement is lost is
 * published again, so consumers MUST deduplicate through the inbox.
 */

export type DeliveryOutcome = "published" | "processed" | "already_processed" | "retry_scheduled" | "dead_lettered" | "not_claimable" | "lease_lost" | "cancelled" | "unsettled"

/**
 * Codes the public error table marks non-retryable for HTTP callers (the
 * client must re-read before retrying) that are transient for a redelivered
 * message: the runner re-executes the handler against fresh state. A generic
 * CONFLICT (e.g. a unique-key violation) is deterministic and stays permanent;
 * STALE_CLAIM is handled as a lost lease. Rolled-back transactions and other
 * RetryablePersistenceErrors are already retryable.
 */
const TRANSIENT_DELIVERY_CODES: ReadonlySet<string> = new Set(["OPTIMISTIC_CONCURRENCY_FAILED"])

/** Errors a framework marks non-retryable (validation, authorization, configuration...) are permanent. */
function isPermanent(error: unknown): boolean {
  return error instanceof FrameworkCoreError && !error.retryable && !TRANSIENT_DELIVERY_CODES.has(error.code)
}

function failureCode(error: unknown): string {
  const code = error && typeof error === "object" ? (error as { code?: unknown }).code : undefined
  return normalizeDeliveryFailureCode(typeof code === "string" ? code : error instanceof Error ? error.name : undefined)
}

function boundedLeaseWork(leaseMs: number, requested: number | undefined): number {
  if (!Number.isSafeInteger(leaseMs) || leaseMs < 2 || leaseMs > MAX_DELIVERY_LEASE_MS) throw new ConfigurationError(`Delivery leaseMs must be an integer from 2 to ${MAX_DELIVERY_LEASE_MS}`)
  // Work must finish comfortably inside the lease so a stale worker cannot act after takeover.
  const ceiling = Math.max(1, Math.floor(leaseMs * 0.8))
  if (requested === undefined) return ceiling
  if (!Number.isSafeInteger(requested) || requested < 1) throw new ConfigurationError("Delivery work timeout must be a positive integer")
  return Math.min(requested, ceiling)
}

/** Runs `work` with an abort signal linked to `parent` and a hard deadline; always releases the timer and listener. */
async function withDeadline<T>(parent: AbortSignal | undefined, timeoutMs: number, work: (signal: AbortSignal) => Promise<T>): Promise<T> {
  const controller = new AbortController()
  const onParentAbort = (): void => controller.abort(parent?.reason ?? new CancelledError())
  parent?.addEventListener("abort", onParentAbort, { once: true })
  // Aborted before we subscribed (e.g. shutdown during claim): `once` listeners never fire for a past abort.
  if (parent?.aborted) controller.abort(parent.reason ?? new CancelledError())
  let timer: ReturnType<typeof setTimeout> | undefined
  const deadline = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => { const error = new TimeoutError("Delivery work deadline exceeded"); controller.abort(error); reject(error) }, timeoutMs)
    controller.signal.addEventListener("abort", () => reject(controller.signal.reason), { once: true })
  })
  void deadline.catch(() => undefined)
  try {
    // Never start work (publish / handler) once the run is already aborted.
    const start = (): Promise<T> => { if (controller.signal.aborted) throw abortSignalError(controller.signal); return work(controller.signal) }
    return await Promise.race([Promise.resolve().then(start), deadline])
  } finally {
    if (timer !== undefined) clearTimeout(timer)
    parent?.removeEventListener("abort", onParentAbort)
  }
}

export interface DeliverOutboxMessageArgs {
  readonly store: OutboxStore
  readonly publisher: EventPublisher
  readonly key: OutboxDeliveryKey
  readonly owner: string
  readonly leaseMs: number
  readonly retry?: BackoffPolicy
  /** Publish deadline; capped at 80% of the lease. */
  readonly publishTimeoutMs?: number
  readonly signal?: AbortSignal
  /**
   * The shutdown deadline (docs/spec/execution.md, "Shutdown"). With it, `signal` only stops new claims: a publish under way
   * goes on until this signal aborts, then has `releaseGraceMs` to finish. One that stopped is released without
   * spending the attempt (needs `store.release`).
   */
  readonly releaseSignal?: AbortSignal
  /** See `releaseSignal`. Default DEFAULT_RELEASE_GRACE_MS. */
  readonly releaseGraceMs?: number
  /** Also release the claim of work still running after the grace (default false): see `DispatcherConfig.releaseUnsettled`. */
  readonly releaseUnsettled?: boolean
  readonly random?: () => number
  /**
   * Sealed outbox (0.12): a message whose seal is wrong, or missing after activation, is dead-lettered with an `OUTBOX_SEAL_*` code
   * and never handed to the publisher.
   */
  readonly seals?: OutboxSealVerifier
  /** Optional tracing: a consumer span, child of the span that appended the record (its envelope's `traceContext`). */
  readonly tracing?: TracingPort
  /** Optional metrics: the attempt count and the lag behind the event, per event type and outcome, of each claimed delivery. */
  readonly metrics?: MetricsPort
}

export async function deliverOutboxMessage(args: DeliverOutboxMessageArgs): Promise<{ readonly outcome: DeliveryOutcome; readonly record: OutboxDeliveryRecord | null }> {
  // The span starts once the claim yields the envelope (its trace context is the parent) and ends with the delivery outcome.
  let span: SpanHandle | undefined
  let claimed: EventEnvelope | undefined
  try {
    const result = await deliverOutboxMessageTraced(args, (envelope) => {
      claimed = envelope
      const tracing = guardTracing(args.tracing)
      const parent = tracing.extract(envelope.traceContext ?? {})
      span = tracing.startSpan(SPAN_NAMES.outboxDeliver, { kind: "consumer", ...(parent !== undefined ? { parent } : {}), attributes: { [SPAN_ATTRIBUTES.outboxEventType]: String(envelope.eventType) } })
      return span
    })
    if (span) {
      if (result.outcome === "published") endSpanOk(span)
      else endSpanFailed(span, { code: `DELIVERY_${result.outcome.toUpperCase()}`, className: "DeliveryOutcome" })
    }
    if (args.metrics !== undefined && claimed !== undefined) recordDeliveryMetrics(args.metrics, claimed, result.outcome, result.record?.attempt)
    return result
  } catch (error) {
    if (span) endSpanError(span, error)
    throw error
  }
}

function recordDeliveryMetrics(metrics: MetricsPort, envelope: EventEnvelope, outcome: DeliveryOutcome, attempt: number | undefined): void {
  const labels = { [METRIC_LABELS.eventType]: String(envelope.eventType), [METRIC_LABELS.outcome]: outcome }
  if (attempt !== undefined) recordMetric(metrics, METRIC_NAMES.outboxDeliveryAttempts, attempt, labels)
  recordMetric(metrics, METRIC_NAMES.outboxDeliveryLag, Math.max(0, Date.now() - Date.parse(envelope.occurredAt)) / 1000, labels)
}

async function deliverOutboxMessageTraced(args: DeliverOutboxMessageArgs, startDeliverSpan: (envelope: EventEnvelope) => SpanHandle): Promise<{ readonly outcome: DeliveryOutcome; readonly record: OutboxDeliveryRecord | null }> {
  const timeoutMs = boundedLeaseWork(args.leaseMs, args.publishTimeoutMs)
  const policy = args.retry ?? DEFAULT_BACKOFF_POLICY
  validateReleaseOptions(args)
  if (args.signal?.aborted || args.releaseSignal?.aborted) return { outcome: "cancelled", record: null }
  // The stop signal gates taking new work; recording the outcome of work already done is never gated.
  const claimed = await guardStop(args.store, OUTBOX_STORE_IO, args.releaseSignal ?? args.signal).claim(args.key, args.owner, args.leaseMs, policy.maxAttempts)
  // A claim of an exhausted record dead-letters it instead of starting another attempt.
  if (claimed?.state === "dead_lettered") return { outcome: "dead_lettered", record: claimed }
  if (!claimed || !claimed.claim) return { outcome: "not_claimable", record: claimed }
  const fence = outboxClaimFence(claimed)!
  const release = async (): Promise<{ readonly outcome: DeliveryOutcome; readonly record: OutboxDeliveryRecord }> =>
    releaseDelivery(claimed, args.store.release && (() => args.store.release!(args.key, fence)))
  // Stopped while the claim was in flight: hand it straight back.
  if (args.releaseSignal !== undefined && (args.releaseSignal.aborted || args.signal?.aborted)) return release()
  const refused = await args.seals?.check(claimed.envelope, args.key)
  if (refused !== undefined) {
    // Quarantine through the dead-letter path: this attempt is the last one. A key this process does not hold (yet) is retried.
    const retryable = refused === "OUTBOX_SEAL_KEY_UNKNOWN"
    const delayMs = retryable && canRetryAfter(policy, claimed.attempt) ? Math.min(MAX_DELIVERY_RETRY_DELAY_MS, computeBackoffDelayMs(policy, claimed.attempt, args.random)) : 0
    try {
      const record = await args.store.recordFailure(args.key, fence, refused, delayMs, retryable ? policy.maxAttempts : claimed.attempt)
      return { outcome: record.state === "dead_lettered" ? "dead_lettered" : "retry_scheduled", record }
    } catch (transitionError) {
      if (transitionError instanceof StaleClaimError) return { outcome: "lease_lost", record: claimed }
      throw transitionError
    }
  }
  const deliverSpan = startDeliverSpan(claimed.envelope)
  const publishSpan = startSpan(args.tracing, SPAN_NAMES.outboxPublish, { kind: "producer", parent: deliverSpan, attributes: { [SPAN_ATTRIBUTES.outboxEventType]: String(claimed.envelope.eventType) } })
  let publishing: Promise<void> | undefined
  try {
    await withDeadline(args.releaseSignal ?? args.signal, timeoutMs, (signal) => publishing = args.publisher.publish(unsealedEnvelope(claimed.envelope), signal))
    endSpanOk(publishSpan)
  } catch (error) {
    endSpanError(publishSpan, error)
    if (args.releaseSignal?.aborted) {
      // A publish that completes inside the grace is recorded, so it is not sent again.
      const settled = publishing && await settledWithin(publishing, args.releaseGraceMs ?? DEFAULT_RELEASE_GRACE_MS)
      if (publishing !== undefined && settled === undefined && args.releaseUnsettled !== true) {
        // Still publishing: releasing now would send it again beside this send. The claim lapses with its lease.
        reportUnsettled(args.releaseSignal, { kind: "outbox", id: claimed.envelope.messageId, type: claimed.envelope.eventType })
        return { outcome: "unsettled", record: claimed }
      }
      if (settled?.ok !== true) return release()
    } else {
      // Shutdown without a releaseSignal: leave the claim to lapse; the next claim counts the attempt.
      if (args.releaseSignal === undefined && args.signal?.aborted) return { outcome: "cancelled", record: claimed }
    const permanent = isPermanent(error)
    const maxAttempts = permanent ? claimed.attempt : policy.maxAttempts
    const delayMs = permanent || !canRetryAfter(policy, claimed.attempt) ? 0 : Math.min(MAX_DELIVERY_RETRY_DELAY_MS, computeBackoffDelayMs(policy, claimed.attempt, args.random))
    try {
      const record = await args.store.recordFailure(args.key, fence, failureCode(error), delayMs, maxAttempts)
      return { outcome: record.state === "dead_lettered" ? "dead_lettered" : "retry_scheduled", record }
    } catch (transitionError) {
      if (transitionError instanceof StaleClaimError) return { outcome: "lease_lost", record: claimed }
      throw transitionError
    }
    }
  }
  try {
    return { outcome: "published", record: await args.store.markPublished(args.key, fence) }
  } catch (error) {
    // Published but not recorded: it will be published again (at-least-once).
    if (error instanceof StaleClaimError) return { outcome: "lease_lost", record: claimed }
    throw error
  }
}

/** Consumers get the envelope as before: the seal is the framework's, and they could not check a keyed one. */
function unsealedEnvelope(envelope: EventEnvelope): EventEnvelope {
  if (envelope.seal === undefined) return envelope
  const { seal: _seal, ...rest } = envelope
  void _seal
  return Object.freeze(rest)
}

/** Releases a delivery claim at shutdown. A store without `release` leaves the claim to lapse with its lease. */
async function releaseDelivery<R>(claimed: R, release: (() => Promise<R>) | undefined): Promise<{ readonly outcome: DeliveryOutcome; readonly record: R }> {
  if (!release) return { outcome: "cancelled", record: claimed }
  try {
    return { outcome: "cancelled", record: await release() }
  } catch (error) {
    if (error instanceof StaleClaimError) return { outcome: "lease_lost", record: claimed }
    throw error
  }
}

/** Builds the initial inbox record for a consumer observing an envelope. */
export function createInboxRecord(envelope: EventEnvelope, consumer: ConsumerDefinition, now: Date): InboxRecord {
  const at = now.toISOString()
  return {
    messageId: envelope.messageId, consumerKey: consumer.key, consumerDefinitionVersion: consumer.definitionVersion, scopeId: envelope.scopeId,
    state: "pending", attempt: 0, replayGeneration: 0, claim: null, firstObservedAt: at, lastObservedAt: at,
    eventFormatVersion: envelope.formatVersion, eventPayloadVersion: envelope.payloadVersion,
    originalProvenance: envelope.provenance, replay: { kind: "original-delivery" }, history: [],
  }
}

export interface ConsumeInboxMessageArgs<T> {
  readonly inbox: InboxPort
  readonly envelope: EventEnvelope
  readonly consumer: ConsumerDefinition
  readonly owner: string
  readonly leaseMs: number
  /**
   * The consumer's local mutation. It runs inside the store's acknowledgement
   * transaction, so its effects commit atomically with "processed". It must
   * finish within the work timeout and honour `signal`.
   */
  readonly handle: (context: { readonly envelope: EventEnvelope; readonly transaction?: unknown; readonly signal: AbortSignal; readonly attempt: number }) => Promise<T>
  /** Handler deadline; capped at 80% of the lease. */
  readonly handleTimeoutMs?: number
  readonly now?: () => Date
  readonly signal?: AbortSignal
  /**
   * The shutdown deadline, as on `DeliverOutboxMessageArgs.releaseSignal`: `signal` then only stops new claims, and a handler
   * still running when this aborts, and past `releaseGraceMs`, keeps its claim until the lease lapses (see `releaseUnsettled`); one that stopped is released without
   * spending the attempt.
   */
  readonly releaseSignal?: AbortSignal
  /** See `releaseSignal`. Default DEFAULT_RELEASE_GRACE_MS. */
  readonly releaseGraceMs?: number
  /** Also release the claim of work still running after the grace (default false): see `DispatcherConfig.releaseUnsettled`. */
  readonly releaseUnsettled?: boolean
  readonly random?: () => number
  /** Optional tracing: a consumer span, child of the span that produced the envelope (its `traceContext`). */
  readonly tracing?: TracingPort
}

function consumerDelay(consumer: ConsumerDefinition, attempt: number, random?: () => number): number {
  if (consumer.backoff) return Math.min(MAX_DELIVERY_RETRY_DELAY_MS, computeBackoffDelayMs(consumer.backoff, attempt, random))
  let delay: unknown
  try {
    delay = consumer.retry.delayMs(attempt)
  } catch {
    delay = undefined
  }
  // Fractional (jitter, 1.5 ** n) and unbounded delays are honoured as far as the store allows.
  if (typeof delay === "number" && delay >= 0) return Number.isFinite(delay) ? Math.min(Math.ceil(delay), MAX_DELIVERY_RETRY_DELAY_MS) : MAX_DELIVERY_RETRY_DELAY_MS
  // NaN, negative, non-numeric or throwing policies must not turn into an immediate retry
  // storm nor abort the failure transition mid-delivery: use the framework default backoff.
  return Math.min(MAX_DELIVERY_RETRY_DELAY_MS, computeBackoffDelayMs(DEFAULT_BACKOFF_POLICY, attempt, random))
}

export async function consumeInboxMessage<T>(args: ConsumeInboxMessageArgs<T>): Promise<{ readonly outcome: DeliveryOutcome; readonly record: InboxRecord | null; readonly result?: T }> {
  const tracing = guardTracing(args.tracing)
  const parent = tracing.extract(args.envelope.traceContext ?? {})
  const span = tracing.startSpan(SPAN_NAMES.inboxConsume, { kind: "consumer", ...(parent !== undefined ? { parent } : {}), attributes: { [SPAN_ATTRIBUTES.outboxEventType]: String(args.envelope.eventType) } })
  try {
    const result = await consumeInboxMessageUntraced(args)
    if (result.outcome === "processed" || result.outcome === "already_processed") endSpanOk(span)
    else endSpanFailed(span, { code: `DELIVERY_${result.outcome.toUpperCase()}`, className: "DeliveryOutcome" })
    return result
  } catch (error) {
    endSpanError(span, error)
    throw error
  }
}

async function consumeInboxMessageUntraced<T>(args: ConsumeInboxMessageArgs<T>): Promise<{ readonly outcome: DeliveryOutcome; readonly record: InboxRecord | null; readonly result?: T }> {
  const { envelope, consumer } = args
  if (envelope.eventType !== consumer.eventType) throw new ConfigurationError(`Consumer ${consumer.key} does not handle ${envelope.eventType}, so the delivery is refused. Fix: add a handler for ${envelope.eventType} to the consumer, or route the event elsewhere.`)
  const timeoutMs = boundedLeaseWork(args.leaseMs, args.handleTimeoutMs)
  validateReleaseOptions(args)
  if (args.signal?.aborted || args.releaseSignal?.aborted) return { outcome: "cancelled", record: null }
  const key: InboxKey = { consumerKey: consumer.key, messageId: envelope.messageId, scopeId: envelope.scopeId }
  const gatedInbox = guardStop(args.inbox, INBOX_IO, args.releaseSignal ?? args.signal)
  const observed = await gatedInbox.observe(createInboxRecord(envelope, consumer, (args.now ?? (() => new Date()))()))
  if (observed.state === "processed") return { outcome: "already_processed", record: observed }
  const maxAttempts = consumer.backoff?.maxAttempts ?? consumer.retry.maxAttempts
  const claimed = await gatedInbox.claim(key, args.owner, args.leaseMs, maxAttempts)
  // A claim of an exhausted record dead-letters it instead of starting another attempt.
  if (claimed?.state === "dead_lettered") return { outcome: "dead_lettered", record: claimed }
  if (!claimed || !claimed.claim) return { outcome: "not_claimable", record: claimed }
  const fence = inboxClaimFence(claimed)!
  const release = async (): Promise<{ readonly outcome: DeliveryOutcome; readonly record: InboxRecord }> =>
    releaseDelivery(claimed, args.inbox.release && (() => args.inbox.release!(key, fence)))
  if (args.releaseSignal !== undefined && (args.releaseSignal.aborted || args.signal?.aborted)) return release()
  const fail = async (code: string, permanent: boolean): Promise<{ outcome: DeliveryOutcome; record: InboxRecord | null }> => {
    try {
      const record = permanent
        ? await args.inbox.deadLetter(key, fence, code)
        : await args.inbox.scheduleRetry(key, fence, code, consumerDelay(consumer, claimed.attempt, args.random), maxAttempts)
      return { outcome: record.state === "dead_lettered" ? "dead_lettered" : "retry_scheduled", record }
    } catch (error) {
      if (error instanceof StaleClaimError) return { outcome: "lease_lost", record: claimed }
      throw error
    }
  }
  // A worker that cannot read this payload version (e.g. mid rolling deploy) backs off
  // so a newer worker can take it; the attempt budget still bounds it.
  if (!consumer.acceptedPayloadVersions.includes(envelope.payloadVersion)) return fail("UNSUPPORTED_PAYLOAD_VERSION", false)
  let acknowledging: Promise<{ record: InboxRecord; result: T }> | undefined
  try {
    const acknowledged = await withDeadline(args.releaseSignal ?? args.signal, timeoutMs, (signal) =>
      acknowledging = args.inbox.acknowledge(key, fence, (transaction) => args.handle({ envelope, ...(transaction !== undefined ? { transaction } : {}), signal, attempt: claimed.attempt })))
    return { outcome: "processed", record: acknowledged.record, result: acknowledged.result }
  } catch (error) {
    if (error instanceof StaleClaimError) return { outcome: "lease_lost", record: claimed }
    if (args.releaseSignal?.aborted) {
      // A handler that commits inside the grace is processed; otherwise the claim is handed back.
      const settled = acknowledging && await settledWithin(acknowledging, args.releaseGraceMs ?? DEFAULT_RELEASE_GRACE_MS)
      if (settled?.ok === true) return { outcome: "processed", record: settled.value.record, result: settled.value.result }
      if (acknowledging !== undefined && settled === undefined && args.releaseUnsettled !== true) {
        reportUnsettled(args.releaseSignal, { kind: "inbox", id: envelope.messageId, type: consumer.key })
        return { outcome: "unsettled", record: claimed }
      }
      return release()
    }
    if (args.releaseSignal === undefined && args.signal?.aborted) return { outcome: "cancelled", record: claimed }
    return fail(failureCode(error), isPermanent(error))
  }
}
