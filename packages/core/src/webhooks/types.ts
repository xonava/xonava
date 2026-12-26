import type { IoContext } from "../operation/deadline"
import type { PersistenceProvider } from "../persistence/provider"
import type { EventEnvelope } from "../events/eventEnvelope"

export type WebhookEndpointStatus = "active" | "paused" | "disabled"
export type WebhookDeliveryStatus = "pending" | "succeeded" | "failed" | "skipped"

/** A signing secret as stored: sealed with field encryption, never readable without the key source. */
export interface StoredWebhookSecret {
  readonly sealed: string
  readonly createdAt: string
  /** Set on a rotated-out secret: it keeps signing until this instant. */
  readonly expiresAt?: string
}

export interface WebhookEndpointRecord {
  readonly id: string
  readonly tenantId: string
  readonly url: string
  readonly description: string
  readonly eventTypes: readonly string[]
  readonly status: WebhookEndpointStatus
  readonly statusReason?: string
  readonly secrets: readonly StoredWebhookSecret[]
  readonly consecutiveFailures: number
  /** Compare-and-set version of management changes. Delivery outcomes move only the failure counter. */
  readonly version: number
  readonly createdAt: string
  readonly updatedAt: string
}

export type WebhookErrorClass =
  | "invalid_url" | "blocked_address" | "dns" | "connect" | "tls" | "timeout" | "redirect" | "network" | "http_error" | "gone" | "throttled" | "secret_unavailable"

/** One attempt. It never carries the response body or an error message. */
export interface WebhookAttempt {
  readonly attempt: number
  readonly generation: number
  readonly at: string
  readonly durationMs: number
  readonly status?: number
  readonly errorClass?: WebhookErrorClass
}

export interface WebhookDeliveryRecord {
  /** Also the `webhook-id` header: the same on every attempt and replay. It sorts by creation time. */
  readonly id: string
  readonly tenantId: string
  readonly endpointId: string
  readonly eventId: string
  readonly eventType: string
  /** The projected JSON body, fixed when the delivery is recorded. */
  readonly body: string
  readonly status: WebhookDeliveryStatus
  /** Attempts made in this generation. */
  readonly attempts: number
  /** Raised by every replay; a job of an older generation does nothing. */
  readonly generation: number
  readonly history: readonly WebhookAttempt[]
  readonly createdAt: string
  readonly updatedAt: string
}

export interface ListWebhookDeliveries {
  readonly endpointId: string
  readonly status?: WebhookDeliveryStatus
  /** Creation window, inclusive start and exclusive end. */
  readonly from?: string
  readonly to?: string
  /** Return ids after this one. */
  readonly after?: string
  readonly limit: number
}

/**
 * Persistence of webhooks. Every read and write is scoped by tenant: a record of another tenant is not found. Only `prune`
 * crosses tenants. `packages/testing` has the in-memory store and the contract every store passes.
 */
/**
 * A store either joins the operation's transaction (`bind`), or writes tables that the application's persistence provider
 * also has registered (`registerWebhookEntities`), so that management can commit its writes and audit record in one batch.
 */
export interface WebhookStore {
  /** Binds the store to an operation's persistence, so its writes join that transaction. A store without it writes on its own. */
  bind?(persistence: PersistenceProvider): WebhookStore
  insertEndpoint(record: WebhookEndpointRecord, io?: IoContext): Promise<void>
  getEndpoint(tenantId: string, id: string, io?: IoContext): Promise<WebhookEndpointRecord | null>
  listEndpoints(tenantId: string, page: { readonly after?: string; readonly limit: number }, io?: IoContext): Promise<readonly WebhookEndpointRecord[]>
  /** Writes `record` if the stored version is `expectedVersion`. */
  updateEndpoint(record: WebhookEndpointRecord, expectedVersion: number, io?: IoContext): Promise<boolean>
  /** Removes the endpoint and its deliveries. */
  /** Removes the delivery rows of an endpoint that was deleted by a batch, which cannot delete by condition. */
  deleteDeliveries(tenantId: string, endpointId: string): Promise<void>
  /** Rejects with `LegalHoldError` when a legal hold keeps the tenant's webhook rows. */
  assertDeletable(tenantId: string): Promise<void>
  deleteEndpoint(tenantId: string, id: string, io?: IoContext): Promise<boolean>
  /** Atomically sets the failure counter to 0 (`success`) or adds one, and returns it. Null when the endpoint is gone. */
  recordEndpointOutcome(tenantId: string, id: string, success: boolean, io?: IoContext): Promise<number | null>
  /** Inserts unless a delivery for the same endpoint and event exists, and returns the stored one. */
  insertDelivery(record: WebhookDeliveryRecord, io?: IoContext): Promise<{ readonly created: boolean; readonly delivery: WebhookDeliveryRecord }>
  getDelivery(tenantId: string, id: string, io?: IoContext): Promise<WebhookDeliveryRecord | null>
  /** Oldest first. */
  listDeliveries(tenantId: string, query: ListWebhookDeliveries, io?: IoContext): Promise<readonly WebhookDeliveryRecord[]>
  /** Writes `record` if the stored attempts and generation are the expected ones. */
  updateDelivery(record: WebhookDeliveryRecord, expected: { readonly attempts: number; readonly generation: number }, io?: IoContext): Promise<boolean>
  /** Deletes at most `limit` finished deliveries last updated before `before`, and returns how many. */
  pruneDeliveries(before: string, limit: number, io?: IoContext): Promise<number>
}

export class WebhookTransportError extends Error {
  constructor(readonly errorClass: WebhookErrorClass, message: string) {
    super(message)
    this.name = "WebhookTransportError"
  }
}

export interface WebhookSendRequest {
  readonly url: string
  readonly headers: Readonly<Record<string, string>>
  readonly body: string
  readonly timeoutMs: number
  readonly signal?: AbortSignal
}

/**
 * Sends one attempt. It must apply the destination guard at send time, follow no redirect, keep no response body and fail
 * with `WebhookTransportError`.
 */
export interface WebhookTransport {
  send(request: WebhookSendRequest): Promise<{ readonly status: number; readonly retryAfter?: string }>
}

/**
 * An event type that may be delivered. `project` alone decides what leaves the system: return the public fields, or
 * `undefined` to send nothing for this event.
 */
export interface WebhookEventDeclaration {
  readonly type: string
  readonly project: (payload: unknown, envelope: EventEnvelope) => Record<string, unknown> | undefined
}
