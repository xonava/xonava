import type { RequestContext } from "@xonava/core/domain"
import type { FieldEncryption } from "@xonava/core/encryption"
import type { IdempotencyPort } from "@xonava/core/events"
import type { JobStore } from "@xonava/core/execution"
import type { OperationDefinition, OperationEnvironment } from "@xonava/core/operation"
import { createWebhookReceiver, createWebhooks, type CreateWebhooksOptions, type ReceivedWebhook, type WebhookStore, type WebhookTransport } from "@xonava/core/webhooks"

export interface OutboundParts {
  readonly store: WebhookStore
  readonly jobs: JobStore
  readonly encryption: FieldEncryption
  readonly transport: WebhookTransport
  readonly environment: OperationEnvironment
  readonly system: CreateWebhooksOptions["system"]
  readonly authorize: CreateWebhooksOptions["authorize"]
  readonly policy?: NonNullable<CreateWebhooksOptions["policy"]>
}

/** Outbound: register `publisher` with the outbox relay and `jobDefinition` with the dispatcher. */
export function composeWebhooks(parts: OutboundParts) {
  return createWebhooks({
    ...parts,
    events: [{
      type: "order.created",
      // Only what is returned here leaves the system.
      project: (payload) => ({ orderId: (payload as { id: string }).id }),
    }],
  })
}

export interface InboundParts {
  readonly secrets: () => readonly string[] | Promise<readonly string[]>
  readonly idempotency: IdempotencyPort<unknown>
  readonly environment: OperationEnvironment
  readonly identity: (message: { readonly operationKey: string }) => RequestContext
  readonly operation: OperationDefinition<ReceivedWebhook, unknown>
}

/** Inbound: route `POST /hooks/billing` to `receiver.receive(request)`. */
export function composeBillingReceiver(parts: InboundParts) {
  return createWebhookReceiver({ source: "billing", ...parts })
}
