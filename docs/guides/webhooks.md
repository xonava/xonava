# Send and receive webhooks

Webhooks are in `@xonava/core/webhooks`. The rules they follow are in [the specification](../spec/webhooks.md).

## Before you start

Apply the webhook migration of your database (PostgreSQL `0020_webhooks.sql`, MySQL `0022_webhooks.sql`, D1
`0021_webhooks.sql`). You also need [field encryption](field-encryption.md) (signing secrets are sealed with it), a job
store and dispatcher, the outbox relay, and an audit sink.

## The composition

This file is compiled and run by the PostgreSQL, MySQL and D1 integration suites, which fail when it differs from what
is shown here.

```ts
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
```

## Choose the transport

| Runtime | Transport | What it guarantees |
|---|---|---|
| Node.js | `createNodeWebhookTransport()` from `@xonava/adapters/node` | Resolves once, refuses any internal address, connects to the checked address |
| Cloudflare Workers | `createFetchWebhookTransport()` from `@xonava/core/webhooks` | Refuses IP literals and local names; cannot check what a name resolves to |

Both refuse redirects and never read the response body.

## Choose the store

`createDrizzlePgWebhookStore(db)`, `createDrizzleMySqlWebhookStore(db)` and `createDrizzleD1WebhookStore(db)` come from the
matching adapter. `createInMemoryWebhookStore()` is for tests.

On D1, also register the tables on the registry of your persistence provider, or management is refused:
`registerWebhookEntities(registry, createD1FrameworkSchema())`.

## Offer endpoint management over HTTP

```text
const handlers = createWebhookHttpHandlers({ webhooks, normalization, adapterDeps })
// add to normalization.routeBindings:   webhookRouteBindings({ scopeResolution })
// add to generateOpenApiDocument:       operations from Object.values(webhookRouteContracts())
// POST /webhooks/endpoints    is served by handlers["endpoints.create"], called with the request
// GET /webhooks/endpoints/:id is served by handlers["endpoints.get"], called with the request and { id }
```

`authorize` receives each action (`endpoints.create`, `deliveries.replay`, ...). For a mutation it returns a decision with
an execution plan, for a read `{ allowed: true }`. The signing secret is in the response of `endpoints.create` and
`endpoints.rotate-secret` only: show it once.

Typed calls: `createOperationClient(webhookRouteContracts(), { baseUrl })`, then `client["endpoints.list"]()`.

## Run the deliveries

Register `webhooks.publisher` as an outbox consumer and `webhooks.jobDefinition` in the job registry. Deliveries are
ordinary tenant jobs, so [fairness](../spec/execution.md#tenant-fairness-normative-opt-in), leases and shutdown apply.
Delete old finished deliveries with `webhooks.retentionPrune({ olderThanMs })` in your retention runner.

## Which writes send a webhook

Webhooks carry the external events your operations publish to the outbox. Generated create, update and delete routes, and
bulk imports, publish none, so they send no webhook. To send one, write through an operation that publishes the event.

## Recover a delivery that stays pending

A replay or a test send enqueues after it commits. If the process or the queue fails in between, the delivery stays
`pending` and nothing sends it. Replay it (`deliveries.replay`), or run `deliveries.replay-range` over the interval with
`status: "pending"`. The `webhook-id` does not change, so a receiver that did get it deduplicates.

## Check a receiver that is not built with this framework

Any [Standard Webhooks](https://www.standardwebhooks.com) library verifies the requests. Deliveries are at least once:
deduplicate by `webhook-id`.
