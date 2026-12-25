# Live updates

Tell connected clients that something changed, so they read it again. The connection carries signals, never data: reads stay on the
routes that authorize them. What is guaranteed is in the [specification](../spec/live.md).

## 1. Declare the topics

```ts
import { ForbiddenError, type RequestContext } from "@xonava/core/domain"
import { defineLiveTopic, liveId } from "@xonava/core/live"

declare function assertMayReadOrder(context: RequestContext, orderId: string, signal: AbortSignal): Promise<void>

export const orderTopic = defineLiveTopic({
  name: "order",
  params: { id: liveId },
  // Your own permission check: the one the read route uses. A ForbiddenError or NotFoundError also means "no".
  authorize: async (context, { id }, { signal }) => { await assertMayReadOrder(context, id, signal); return true },
})
```

`authorize` runs when a client subscribes and again at every recheck, so it should be about as cheap as one read. Only `true` admits.
Whoever is admitted learns that and when something under the topic changed. Do not put anything secret in a `kind` or an `id`.

## 2. Publish after the commit

```ts
import { liveTopicKey, publishLiveSignals, type LiveBus } from "@xonava/core/live"
import type { RequestContext } from "@xonava/core/domain"
import { orderTopic } from "./topics"

declare const bus: LiveBus

export const orderChanged = (context: RequestContext, id: string) =>
  publishLiveSignals(bus, context.scopeId, [{ topic: liveTopicKey(orderTopic, { id }), kind: "changed" }])
```

`publishLiveSignals` never throws and waits at most 5 seconds. Always build the topic with `liveTopicKey`.

## 3. Choose the bus

| Bus | Use it for |
| --- | --- |
| `createInMemoryLiveBus()` | One process, and tests |
| `createPostgresLiveBus()` from `@xonava/adapters/live-postgres` | Several processes that share a PostgreSQL database |
| `createDurableLiveBus()` from `@xonava/adapters/live-cloudflare` | Cloudflare |
| Your own `LiveBus` over a broker | Many messages. `encodeLiveBatch`, `decodeLiveBatch` and `liveGapBatch` do the encoding and the control messages; prove it with `runLiveBusContractTests` from `@xonava/testing/contracts/live-bus` |

```ts
import pg from "pg"
import { createPostgresLiveBus } from "@xonava/adapters/live-postgres"

const connectionString = process.env.DATABASE_URL!
const pool = new pg.Pool({ connectionString })

export const bus = createPostgresLiveBus({
  publisher: pool,
  // A connection of its own for LISTEN. It must not go through a transaction pooler.
  connect: async () => { const client = new pg.Client({ connectionString }); await client.connect(); return client },
})
```

Each process uses one extra database connection while it has listeners. A lost connection is replaced with a growing wait, and every
client is then told to read again. Any database role that can connect can `NOTIFY` on the channel and so end connections; it cannot read
anything or make a client see data.

## 4. Open connections on Node

Install the optional peer `ws`.

```ts
import { createServer } from "node:http"
import type { RequestContext } from "@xonava/core/domain"
import type { ShutdownCoordinator } from "@xonava/core/execution"
import { createLiveHub, type LiveBus } from "@xonava/core/live"
import { createNodeLiveEndpoint } from "@xonava/adapters/live-node"
import { registerHttpServer } from "@xonava/adapters/node"
import { orderTopic } from "./topics"

declare const bus: LiveBus
declare const shutdown: ShutdownCoordinator
declare function resolveContext(request: Request): Promise<RequestContext>

const server = createServer()
const hub = createLiveHub({ bus, topics: [orderTopic] })
const live = createNodeLiveEndpoint({
  hub,
  path: "/live",
  origin: "https://api.example.com",
  allowedOrigins: ["https://app.example.com"],
  resolveContext,
})
live.attach(server)
registerHttpServer(shutdown, server)
live.register(shutdown)
```

- **`resolveContext`** is what your other routes use: `resolveEndpointRequestContext({ request, routeKey, normalization })`. It is
  called before the connection is accepted and again at every recheck with the same headers. It must read the session from its store
  each time: one that trusts a signed cookie until it expires cannot notice a sign-out.
- **`allowedOrigins`** is what stops another site from opening a connection with your user's cookies. CORS does not apply to
  WebSockets. List exact origins. `allowMissingOrigin: true` also admits clients that are not browsers.
- **Credentials never go in the URL.** A query string is refused. Browsers cannot set headers on a WebSocket, so use a cookie there.
- **A reverse proxy** must pass the upgrade on, and its idle time limit must be above the client's ping interval.

## 4b. Open connections on Cloudflare

One Durable Object per scope holds the connections. It hibernates while nothing happens, and the sockets stay open.

```ts
import { DurableObject } from "cloudflare:workers"
import type { RequestContext } from "@xonava/core/domain"
import type { LiveMessage, LiveRevocation } from "@xonava/core/live"
import { createDurableLiveScope, createLiveUpgradeForwarder, type DurableLiveScope } from "@xonava/adapters/live-cloudflare"
import { orderTopic } from "./topics"

interface Env { LIVE: DurableObjectNamespace<LiveScope> }
declare function resolveContext(env: Env, request: Request): Promise<RequestContext>
const allowedOrigins = ["https://app.example.com"]

export class LiveScope extends DurableObject<Env> {
  private readonly live: DurableLiveScope
  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env)
    this.live = createDurableLiveScope({ ctx, namespace: env.LIVE, topics: [orderTopic], allowedOrigins, resolveContext: (request) => resolveContext(env, request) })
  }
  fetch(request: Request) { return this.live.fetch(request) }
  webSocketMessage(socket: WebSocket, message: string | ArrayBuffer) { return this.live.webSocketMessage(socket, message) }
  webSocketClose(socket: WebSocket, code: number) { return this.live.webSocketClose(socket, code) }
  webSocketError(socket: WebSocket) { return this.live.webSocketError(socket) }
  alarm() { return this.live.alarm() }
  publishLive(scopeId: string, messages: readonly LiveMessage[]) { return this.live.publishLive(scopeId, messages) }
  revokeLive(target: LiveRevocation) { return this.live.revokeLive(target) }
}

export default {
  fetch(request: Request, env: Env) {
    const forward = createLiveUpgradeForwarder({ namespace: env.LIVE, allowedOrigins, resolveContext: (given) => resolveContext(env, given) })
    return forward(request)
  },
}
```

- Publish from a Worker with `createDurableLiveBus({ namespace: env.LIVE })`. Create the scope object in the constructor, as above.
- **Throughput.** One object is one thread. Cloudflare gives a soft limit of 1,000 requests per second for one object, and every
  publish is a request. A scope with more changes than that needs coarser topics or fewer publishes; the adapter does not split a scope.
- **Waking up costs.** After hibernation each connection is checked again before it gets anything, and an alarm runs the checks while
  connections are open. Raise `recheckMs` if that is too much; it is also how long a lost permission can stay in use.
- **Stored credentials.** The runtime keeps the headers in `keepHeaders` (default `cookie`, `authorization`, `cf-connecting-ip`) with
  each open socket, because the caller is resolved again from them. The URL, the headers and the subscriptions of one connection must
  fit in 16 KB; a subscription that does not fit is refused with `limit`.
- The object's alarm belongs to the adapter. Do not set another one in the same class.

## 5. End access

```ts
import { revokeLiveConnections, type LiveBus } from "@xonava/core/live"

declare const bus: LiveBus

export async function signedOut(scopeId: string, sessionId: string) {
  await revokeLiveConnections(bus, { scopeId, sessionId })
}
```

Call it after you ended the session or changed the permission, not before: a client that connects again is resolved again. It ends the
connections on every process, by `principalId`, `sessionId` or `everyone: true` in one scope. A session that is valid in several scopes
needs one call for each. If the bus fails it rejects, and the connections end at their next check. Without any call a lost permission
is noticed at the recheck.

## 6. The client

`@xonava/core/live-client` runs in a browser and imports nothing of the server. It says when to read; it never reads.

```ts
import { createLiveClient } from "@xonava/core/live-client"

declare function readOrder(id: string): Promise<void>
declare function askToSignIn(): void

const live = createLiveClient({ url: "wss://api.example.com/live", onStop: (reason) => { if (reason === "accessEnded") askToSignIn() } })
const stop = live.subscribe("order", { id: "1" }, () => readOrder("1"), { onEnd: ({ reason }) => { console.warn(`not watched: ${reason}`) } })

export { live, stop }
```

- **Read in `onChange`, not before `subscribe`.** `onChange` is always called once when the subscription is confirmed, with the reason
  `subscribed`. Do the first read there. A read made earlier can miss a change that happens before the confirmation.
- **Reasons.** `subscribed`, `changed`, and `gap`: signals may have been missed, after every new connection or because the server says
  so. Read again for each of them.
- **Order your own reads.** Two reads can overlap and finish in the wrong order. Keep the answer of the one that started last.
- **Bursts.** `minIntervalMs`, on the client or on one subscription, is the least time between two calls. The changes in between are
  reported by one call at the end, so the last change is never dropped.
- **One connection.** Equal topics share one subscription. The connection opens with the first and is not closed when the last one
  stops; `close()` ends it, with every timer and subscription.
- **Refused or ended.** `onEnd` gets `denied`, `limit` or `ended`, and that topic is not asked for again. Subscribe again when
  something changed, for example the user's role.
- **Reconnecting** waits a random time below a limit that doubles from `baseDelayMs` (1 s) to `maxDelayMs` (30 s). After the close codes
  `accessEnded` and `protocolError` the client stops and calls `onStop`. After signing in, call `resume()`.
- **Call `close()` when the user signs out.** A browser does not tell a page why a WebSocket was refused, so a client without a session
  cannot tell it from a network failure and goes on trying.

Another client needs the subprotocol `xonava.live.v1`, a ping at about a third of `idleMs` (`{"type":"ping"}` in exactly these
characters on Cloudflare, where it is answered without waking the object), and the same rules. The messages and the
[close codes](../spec/live.md#close-codes) are in the specification.

## 7. Entities

For an entity made with `defineEntity` you declare no topic and publish nothing yourself. Add `live` to the runtime of its routes, and
give the hub the entity's topics.

### Server

```ts
import { createServer } from "node:http"
import type { CompiledEntityDefinition } from "@xonava/core/entity"
import { createInMemoryLiveBus, createLiveHub, defineEntityLiveTopics } from "@xonava/core/live"
import { CRUD, entityLiveAccess, resolveEndpointRequestContext, type CrudRuntime } from "@xonava/adapters/http"
import { createNodeLiveEndpoint } from "@xonava/adapters/live-node"

interface Order { id: string; tenantId: string; status: string; version: number }
// Your entity, with the module key "sales" and the name "Order", and the runtime of its routes.
declare const orders: CompiledEntityDefinition<Order, Partial<Order>, Partial<Order>>
declare const base: CrudRuntime

const bus = createInMemoryLiveBus()
const runtime: CrudRuntime = { ...base, live: { bus } }

export const handlers = CRUD(orders, runtime)

const hub = createLiveHub({ bus, topics: defineEntityLiveTopics([entityLiveAccess(orders, runtime)]) })
const live = createNodeLiveEndpoint({
  hub,
  path: "/live",
  origin: "https://api.example.com",
  allowedOrigins: ["https://app.example.com"],
  resolveContext: (request) => resolveEndpointRequestContext({ request, routeKey: "list", normalization: runtime.requestNormalization }),
})
export const server = createServer()
live.attach(server)
```

### Client

```ts
import { createLiveClient } from "@xonava/core/live-client"

declare function showOrders(rows: readonly { id: string; status: string }[]): void
declare function showOrder(row: { id: string; status: string }): void

const live = createLiveClient({ url: "wss://api.example.com/live", minIntervalMs: 500 })
const entity = "sales:Order"

let latest = 0
async function readList() {
  const mine = ++latest
  const response = await fetch("https://api.example.com/orders", { credentials: "include" })
  // Only the read that started last is shown.
  if (response.ok && mine === latest) showOrders((await response.json() as { rows: { id: string; status: string }[] }).rows)
}

// Every change in the list, and the changes of the customers it shows.
live.subscribe("entity.list", { entity }, readList, { also: [{ topic: "entity.list", params: { entity: "sales:Customer" } }] })

/** One record. Call the returned function when it is no longer shown. */
export const watchOrder = (id: string) => live.subscribe("entity.record", { entity, id }, async () => {
  const response = await fetch(`https://api.example.com/orders/${encodeURIComponent(id)}`, { credentials: "include" })
  if (response.ok) showOrder(await response.json() as { id: string; status: string })
})
```

`also` needs those entities in `defineEntityLiveTopics` too.

### The topics

| Topic | Parameters | Who may subscribe |
| --- | --- | --- |
| `entity.list` | `entity` | Who may call the entity's list route |
| `entity.record` | `entity`, `id` | Who may read that record through the detail route |

- `entity` is `<module>:<entity>`, or `<module>:<namespace>:<entity>`. `liveEntityKey(definition)` builds it.
- `id` must be the primary key exactly as the record has it. Another spelling, such as an upper-case UUID, is refused.
- The list topic never says which record changed, because a subscriber may not be allowed to read it. It does tell them **that**
  something in the entity changed in their scope, also in rows they cannot read. If that is too much, serve
  records only: `defineEntityLiveTopics([{ ...entityLiveAccess(orders, runtime), list: () => false }])`.
- The record check reads the record, once for each record subscription and recheck. For many rows on one screen, subscribe to the list.
- The checks apply the capability, the policies, the row scope and the tenant scope of the routes. They apply no rate limit and write
  no read audit. `resolveContext` must accept no caller that the routes would refuse.

### Which writes signal

| Write | Signals |
| --- | --- |
| Generated create, update and delete | The list and the record, with `live` in the runtime |
| Bulk import | Once for each batch, with `live` in the runtime |
| An approval applied through `createApprovalHandlers` | The target's list and record, with `live`, `getCacheAdapter` and `liveEntities` |
| `createFrameworkWriteHandler` and custom actions of your own | With its `live` option |
| Jobs, workflows and other operations | Only with `liveChangeEffect`, below |
| Raw SQL, another service, a migration, a restore | Never. Call `publishLiveChange` where you know of it |

```ts
import type { RequestContext } from "@xonava/core/domain"
import type { CacheAdapter } from "@xonava/core/cache"
import type { CompiledEntityDefinition } from "@xonava/core/entity"
import { liveChangeEffect, type LiveBus } from "@xonava/core/live"
import type { MutationOperationContext } from "@xonava/core/operation"
import { invalidateEntityCache } from "@xonava/adapters/http"

declare const bus: LiveBus
declare const orders: CompiledEntityDefinition<any, any, any>
declare const getCacheAdapter: () => Promise<CacheAdapter>

/** In `execute` of an operation, after its writes. */
export async function ordersChanged(operation: MutationOperationContext, context: RequestContext, ids: readonly string[]) {
  await operation.addEffect(liveChangeEffect({
    bus,
    change: { entity: orders, ids },
    scopeId: context.scopeId,
    // Always, when the entity is cached: a client reads as soon as it is told.
    invalidate: () => invalidateEntityCache({ definition: orders, context, getCacheAdapter }),
  }))
}
```

- The effect runs once, after the commit, and is dropped with a rollback. Give **one** effect all the ids of the operation.
- A change of more than 100 records signals only the list. A screen that watches one record and must see such changes subscribes to the
  list too, with `also`.
- In a write handler, `changes: [orders]` clears the cached answers and signals, in that order, also after a crash ([custom endpoints](custom-endpoints.md#a-custom-write)).
- In a write handler that has `invalidateTags`, use the handler's `live` option and not the effect: effects run before the handler
  invalidates.

### The order

A write commits, retires the cached answers, and then signals. So whoever reads because of the signal gets the new value. If the cache
cannot be invalidated, nothing is signalled and the request fails with the write committed; the retry with the same idempotency key
invalidates and signals. A signal that cannot be sent never fails the write.

If you read from a replica that is behind, the read after a signal can still return the old row. Read such screens from the primary.

## Limits

Set them with `createLiveHub({ limits, timings })`, or on the Durable Object with `createDurableLiveScope({ limits, timings })`.

| `limits` | Default | Range | When it is reached |
| --- | --- | --- | --- |
| `maxConnections` | 10 000 | 1 to 1 000 000 | New connections get 503. Per object on Cloudflare, which itself allows 32,768 |
| `maxConnectionsPerPrincipal` | 20 | 1 to 1 000 000 | 429. Per process, so a caller can have as many on each |
| `maxSubscriptionsPerConnection` | 100 | 1 to 10 000 | The subscription is refused with `limit` |
| `maxInboundBytes` | 4 096 | 256 to 1 048 576 | Closed: 1009 on Node, 4413 on Cloudflare |
| `maxInboundMessagesPer10s` | 200 | 1 to 100 000 | Closed with 4429 |
| `idleMs` | 90 000 | 1 000 to 86 400 000 | Closed with 4408 |
| `maxOutboundBytes` | 262 144 | 1 024 to 67 108 864 | Closed with 4430. Not enforced on Cloudflare, which does not report it |
| `maxHeldSignals` | 256 | 1 to 10 000 | The client is told to read everything again instead of getting each signal |

| `timings` | Default | Range | What it does |
| --- | --- | --- | --- |
| `recheckMs` | 60 000 | 1 000 to 86 400 000 | The longest time between two checks of a connection |
| `checkTimeoutMs` | 10 000 | 10 to 600 000 | The time limit of one check |
| `checkConcurrency` | 16 | 1 to 1 000 | Checks running at once |
| `coalesceMs` | 50 | 0 to 10 000 | Equal signals within this time are sent once |

The checks are a steady load: connections divided by `recheckMs`, each resolving one caller and authorizing its subscriptions. 10,000
connections at the defaults are about 170 to 210 checks per second. If they take so long that one waits for a whole interval, its
connection is closed. Raise `recheckMs` or `checkConcurrency` before that happens, and watch `live.check.failed`.
