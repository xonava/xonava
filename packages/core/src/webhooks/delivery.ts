import type { EventEnvelope } from "../events/eventEnvelope"
import type { EventPublisher } from "../events/durability/outboxStore"
import { computeNextAttemptAt } from "../execution/retryPolicy"
import { JobIdempotencyConflictError, PermanentJobError, type JobDefinition, type JobStore, type RetryPolicy } from "../execution/types"
import { ConfigurationError, ValidationError } from "../domain/errors"
import type { RequestContext } from "../domain/requestContext"
import { settingsWithDefaults, type SettingRules } from "../domain/settings"
import { MAX_DELIVERY_RETRY_DELAY_MS } from "../events/durability/delivery"
import type { FieldEncryption } from "../encryption/fieldEncryption"
import { createDurableExecutionAuthority } from "../security/durableExecutionAuthority"
import { signWebhook } from "./signature"
import { WebhookTransportError, type WebhookAttempt, type WebhookDeliveryRecord, type WebhookEndpointRecord, type WebhookErrorClass, type WebhookEventDeclaration, type WebhookStore, type WebhookTransport } from "./types"

export const WEBHOOK_DELIVERY_JOB_TYPE = "xonava.webhooks.deliver"
export const WEBHOOK_TEST_EVENT_TYPE = "webhooks.test"
export const MAX_WEBHOOK_BODY_BYTES = 256 * 1024
const MAX_ATTEMPT_HISTORY = 20
const SECRET_KIND = "xonava.webhook-secret"

export interface WebhookDeliveryPolicy {
  /** How often one delivery is tried before it counts as dead. */
  readonly maxAttempts?: number
  /** The first wait before a retry. */
  readonly delayMs?: number
  /** Each further wait is this many times longer. */
  readonly backoffMultiplier?: number
  /** The longest wait before a retry. */
  readonly maxDelayMs?: number
  /** The longest `Retry-After` of a receiver that is honoured. */
  readonly maxRetryAfterMs?: number
  /** Failed attempts in a row that pause an endpoint. */
  readonly autoPauseAfter?: number
  /** Time limit of one attempt. */
  readonly timeoutMs?: number
  /** Endpoints one tenant may have. */
  readonly maxEndpointsPerTenant?: number
}

export type ResolvedWebhookPolicy = Required<WebhookDeliveryPolicy>

export const WEBHOOK_DELIVERY_RULES: SettingRules<WebhookDeliveryPolicy> = Object.freeze({
  maxAttempts: { default: 8, min: 1, max: MAX_ATTEMPT_HISTORY },
  delayMs: { default: 5_000, min: 1, max: MAX_DELIVERY_RETRY_DELAY_MS },
  backoffMultiplier: { default: 4, min: 1, max: 100 },
  maxDelayMs: { default: 6 * 3_600_000, min: 1, max: MAX_DELIVERY_RETRY_DELAY_MS },
  maxRetryAfterMs: { default: 3_600_000, min: 1, max: MAX_DELIVERY_RETRY_DELAY_MS },
  autoPauseAfter: { default: 20, min: 1, max: 10_000 },
  timeoutMs: { default: 15_000, min: 1, max: 600_000 },
  maxEndpointsPerTenant: { default: 20, min: 1, max: 100 },
})

export function resolveWebhookPolicy(policy?: WebhookDeliveryPolicy): ResolvedWebhookPolicy {
  return settingsWithDefaults("Webhook policy", WEBHOOK_DELIVERY_RULES, policy) as ResolvedWebhookPolicy
}

/**
 * What the host's system identity is asked for: a frozen request context of `tenantId` whose route is bound to
 * `operationKey`.
 */
export interface WebhookSystemRequest {
  readonly tenantId: string
  readonly operationKey: string
  readonly correlationId: string
}

export interface WebhookRuntime {
  readonly store: WebhookStore
  readonly jobs: JobStore
  readonly encryption: FieldEncryption
  readonly transport: WebhookTransport
  readonly events: ReadonlyMap<string, WebhookEventDeclaration>
  readonly policy: ResolvedWebhookPolicy
  /** The declared system identity, for one tenant: it enqueues deliveries and pauses or disables endpoints. */
  readonly system: (request: WebhookSystemRequest) => RequestContext
  readonly now: () => Date
  readonly id: () => string
  readonly random: () => number
  /** Pauses or disables an endpoint as an audited system operation. */
  readonly stopEndpoint: (tenantId: string, endpointId: string, status: "paused" | "disabled", reason: string) => Promise<void>
}

export const sealWebhookSecret = (runtime: Pick<WebhookRuntime, "encryption">, tenantId: string, endpointId: string, secret: string): Promise<string> =>
  runtime.encryption.session().sealDocument({ kind: SECRET_KIND, tenantId, id: endpointId }, secret)

async function openSecrets(runtime: WebhookRuntime, endpoint: WebhookEndpointRecord): Promise<string[]> {
  const now = runtime.now().toISOString()
  const session = runtime.encryption.session()
  const live = endpoint.secrets.filter((secret) => secret.expiresAt === undefined || secret.expiresAt > now)
  return Promise.all(live.map((secret) => session.openDocument({ kind: SECRET_KIND, tenantId: endpoint.tenantId, id: endpoint.id }, secret.sealed)))
}

/** A delivery id sorts by creation time. */
export function webhookDeliveryId(now: Date, unique: string): string {
  return `whd_${now.getTime().toString(36).padStart(9, "0")}${unique.replace(/[^a-zA-Z0-9]/g, "").slice(0, 40)}`
}

export function newWebhookDelivery(runtime: WebhookRuntime, endpoint: WebhookEndpointRecord, event: { readonly eventId: string; readonly eventType: string; readonly body: string }): WebhookDeliveryRecord {
  const now = runtime.now()
  return {
    id: webhookDeliveryId(now, runtime.id()), tenantId: endpoint.tenantId, endpointId: endpoint.id, ...event,
    status: endpoint.status === "active" ? "pending" : "skipped", attempts: 0, generation: 1, history: [], createdAt: now.toISOString(), updatedAt: now.toISOString(),
  }
}

/** Enqueues the next attempt. The key makes a repeat of this call, after a crash or a redelivery, add nothing. */
export async function enqueueWebhookAttempt(runtime: WebhookRuntime, delivery: WebhookDeliveryRecord, runAt?: Date, traceContext?: import("../telemetry/tracing").TraceContext): Promise<void> {
  const attempt = delivery.attempts + 1
  const key = `xwh:${delivery.id}:${delivery.generation}:${attempt}`
  const request = runtime.system({ tenantId: delivery.tenantId, operationKey: WEBHOOK_DELIVERY_JOB_TYPE, correlationId: key })
  if (request.scope.kind !== "tenant" || request.scope.tenantId !== delivery.tenantId) throw new ConfigurationError("The webhook system identity must be scoped to the tenant it is asked for. Fix: return a tenant request context for that tenant.")
  try {
    await runtime.jobs.enqueue({
      requester: { scope: "system" },
      job: {
        executionScope: request.scope, jobType: WEBHOOK_DELIVERY_JOB_TYPE, jobVersion: 1, idempotencyKey: key, partitionKey: delivery.id,
        payload: { deliveryId: delivery.id, generation: delivery.generation, attempt }, ...(runAt === undefined ? {} : { runAt }), ...(traceContext === undefined ? {} : { traceContext }),
      },
      authority: createDurableExecutionAuthority({ from: { request }, causation: { kind: "operation", operationId: key }, basis: { kind: "system", reason: "webhook delivery" }, definitionVersion: 1, now: runtime.now() }),
    })
  } catch (error) {
    // The key names one attempt, so a job stored under it is that attempt, whatever its authority and time say.
    if (!(error instanceof JobIdempotencyConflictError)) throw error
  }
}

/**
 * The outbox consumer: records one delivery per subscribed endpoint of the event's tenant and enqueues it. Publishing the
 * same message again adds nothing. An event without a tenant, or of a type that was not declared, is ignored.
 */
export function createWebhookPublisher(runtime: WebhookRuntime): EventPublisher {
  return {
    async publish(envelope: EventEnvelope): Promise<void> {
      const declaration = runtime.events.get(envelope.eventType)
      if (declaration === undefined || envelope.scope.kind !== "tenant") return
      const tenantId = envelope.scope.tenantId
      // Every store keys a delivery by it, in a column of this width.
      if (envelope.messageId.length > 255) throw new ValidationError("A webhook event needs a message id of at most 255 characters.")
      // The largest limit, not the configured one: lowering it must not silence endpoints that already exist.
      const endpoints = (await runtime.store.listEndpoints(tenantId, { limit: 100 }))
        .filter((endpoint) => endpoint.status !== "disabled" && endpoint.eventTypes.includes(envelope.eventType))
      if (endpoints.length === 0) return
      const data = declaration.project(envelope.payload, envelope)
      if (data === undefined) return
      const body = JSON.stringify({ type: envelope.eventType, timestamp: envelope.occurredAt, data })
      if (new TextEncoder().encode(body).byteLength > MAX_WEBHOOK_BODY_BYTES) throw new ValidationError(`The webhook body projected for ${envelope.eventType} exceeds ${MAX_WEBHOOK_BODY_BYTES} bytes. Fix: project fewer fields.`)
      for (const endpoint of endpoints) {
        const { delivery } = await runtime.store.insertDelivery(newWebhookDelivery(runtime, endpoint, { eventId: envelope.messageId, eventType: envelope.eventType, body }))
        if (delivery.status === "pending" && delivery.attempts === 0 && delivery.generation === 1) await enqueueWebhookAttempt(runtime, delivery, undefined, envelope.traceContext)
      }
    },
  }
}

/** `Retry-After` as seconds or an HTTP date, in milliseconds from now; undefined when it says neither. */
export function parseRetryAfter(value: string | undefined, now: Date): number | undefined {
  if (value === undefined) return undefined
  if (/^\s*\d{1,9}\s*$/.test(value)) return Number(value) * 1000
  const date = Date.parse(value)
  return Number.isNaN(date) ? undefined : Math.max(0, date - now.getTime())
}

interface Outcome {
  readonly success: boolean
  readonly status?: number
  readonly errorClass?: WebhookErrorClass
  readonly retryAfterMs?: number
}

async function attemptSend(runtime: WebhookRuntime, endpoint: WebhookEndpointRecord, delivery: WebhookDeliveryRecord, signal: AbortSignal | undefined): Promise<Outcome> {
  let secrets: string[]
  try {
    secrets = await openSecrets(runtime, endpoint)
  } catch {
    return { success: false, errorClass: "secret_unavailable" }
  }
  if (secrets.length === 0) return { success: false, errorClass: "secret_unavailable" }
  const timestamp = Math.floor(runtime.now().getTime() / 1000)
  const headers = { "content-type": "application/json", "user-agent": "xonava-webhooks", ...signWebhook({ id: delivery.id, timestamp, body: delivery.body, secrets }) }
  try {
    const response = await runtime.transport.send({ url: endpoint.url, headers, body: delivery.body, timeoutMs: runtime.policy.timeoutMs, ...(signal === undefined ? {} : { signal }) })
    const { status } = response
    if (status >= 200 && status < 300) return { success: true, status }
    if (status === 410) return { success: false, status, errorClass: "gone" }
    if (status === 429 || status === 503) {
      const retryAfterMs = parseRetryAfter(response.retryAfter, runtime.now())
      return { success: false, status, errorClass: "throttled", ...(retryAfterMs === undefined ? {} : { retryAfterMs }) }
    }
    return { success: false, status, errorClass: status >= 300 && status < 400 ? "redirect" : "http_error" }
  } catch (error) {
    return { success: false, errorClass: error instanceof WebhookTransportError ? error.errorClass : "network" }
  }
}

function retryAt(runtime: WebhookRuntime, attempt: number, retryAfterMs: number | undefined): Date | null {
  const { maxAttempts, delayMs, backoffMultiplier, maxDelayMs, maxRetryAfterMs } = runtime.policy
  const policy: RetryPolicy = { maxAttempts, delayMs, backoffMultiplier, maxDelayMs }
  const now = runtime.now()
  const next = computeNextAttemptAt({ policy, attempt, now })
  if (next === null) return null
  // Up to 20% of jitter, so deliveries that failed together do not return together.
  const backoff = (next.getTime() - now.getTime()) * (1 + runtime.random() * 0.2)
  return new Date(now.getTime() + Math.max(backoff, Math.min(retryAfterMs ?? 0, maxRetryAfterMs)))
}

interface Payload { readonly deliveryId: string; readonly generation: number; readonly attempt: number }

function decodePayload(input: unknown): Payload {
  const value = input as Partial<Payload> | null
  if (typeof value?.deliveryId !== "string" || !Number.isSafeInteger(value.generation) || !Number.isSafeInteger(value.attempt)) throw new PermanentJobError("Webhook delivery job payload is malformed")
  return { deliveryId: value.deliveryId, generation: value.generation!, attempt: value.attempt! }
}

/**
 * One job is one attempt: the dispatcher's claim, lease and fence keep two workers off it, and `attempts` in the delivery
 * row is compared and set, so a second run records nothing. A crash between the send and that write sends again with the
 * same `webhook-id`: delivery is at least once. The job's own attempts cover only failures of the store or the queue.
 */
export function createWebhookDeliveryJob(runtime: WebhookRuntime): JobDefinition<Payload> {
  return {
    type: WEBHOOK_DELIVERY_JOB_TYPE,
    version: 1,
    scope: "tenant",
    maxAttempts: 10,
    retryDelayMs: 30_000,
    retryBackoffMultiplier: 2,
    decodePayload,
    async execute({ payload, executionScope, signal, traceContext }) {
      if (executionScope.kind !== "tenant") throw new PermanentJobError("Webhook delivery runs in a tenant scope only")
      const tenantId = executionScope.tenantId
      const delivery = await runtime.store.getDelivery(tenantId, payload.deliveryId)
      if (delivery === null || delivery.generation !== payload.generation || delivery.status !== "pending") return { success: true }
      // Recorded already: only the next job may be missing, after a crash between the write and the enqueue.
      if (delivery.attempts >= payload.attempt) {
        await enqueueWebhookAttempt(runtime, delivery, undefined, traceContext)
        return { success: true }
      }
      const expected = { attempts: delivery.attempts, generation: delivery.generation }
      const endpoint = await runtime.store.getEndpoint(tenantId, delivery.endpointId)
      if (endpoint === null || endpoint.status !== "active") {
        await runtime.store.updateDelivery({ ...delivery, status: "skipped", updatedAt: runtime.now().toISOString() }, expected)
        return { success: true }
      }
      const started = runtime.now()
      const outcome = await attemptSend(runtime, endpoint, delivery, signal)
      const finished = runtime.now()
      const attempt = delivery.attempts + 1
      const record: WebhookAttempt = {
        attempt, generation: delivery.generation, at: started.toISOString(), durationMs: Math.max(0, finished.getTime() - started.getTime()),
        ...(outcome.status === undefined ? {} : { status: outcome.status }), ...(outcome.errorClass === undefined ? {} : { errorClass: outcome.errorClass }),
      }
      const next = outcome.success || outcome.errorClass === "gone" ? null : retryAt(runtime, attempt, outcome.retryAfterMs)
      const updated: WebhookDeliveryRecord = {
        ...delivery, attempts: attempt, status: outcome.success ? "succeeded" : next === null ? "failed" : "pending",
        history: [...delivery.history, record].slice(-MAX_ATTEMPT_HISTORY), updatedAt: finished.toISOString(),
      }
      if (!(await runtime.store.updateDelivery(updated, expected))) return { success: true }
      const failures = await runtime.store.recordEndpointOutcome(tenantId, endpoint.id, outcome.success)
      if (outcome.errorClass === "gone") await runtime.stopEndpoint(tenantId, endpoint.id, "disabled", "the receiver answered 410 Gone")
      else if (!outcome.success && failures !== null && failures >= runtime.policy.autoPauseAfter) await runtime.stopEndpoint(tenantId, endpoint.id, "paused", `${failures} consecutive attempts failed`)
      if (updated.status === "pending") await enqueueWebhookAttempt(runtime, updated, next!, traceContext)
      return { success: true }
    },
  }
}
