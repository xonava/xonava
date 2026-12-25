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

A client opens a `WebSocket` with the subprotocol `xonava.live.v1`, and:

- sends `{"type":"ping"}` at about a third of the `idleMs` in `ready`, in exactly these characters on Cloudflare, where that ping is answered without waking the object;
- subscribes, waits for `subscribed`, and then reads;
- reads again on a `signal`, and reads everything on a `gap` and after every new connection;
- waits a random, growing time before it connects again, and spreads its reads after a `gap`, which every client gets at once.

The messages and the [close codes](../spec/live.md#close-codes) are in the specification.

## Limits

Set them with `createLiveHub({ limits, timings })`, or on the Durable Object with `createDurableLiveScope({ limits, timings })`.

| `limits` | Default | Range | When it is reached |
| --- | --- | --- | --- |
| `connections` | 10 000 | 1 to 1 000 000 | New connections get 503. Per object on Cloudflare, which itself allows 32,768 |
| `connectionsPerPrincipal` | 20 | 1 to 1 000 000 | 429. Per process, so a caller can have as many on each |
| `subscriptionsPerConnection` | 100 | 1 to 10 000 | The subscription is refused with `limit` |
| `inboundBytes` | 4 096 | 256 to 1 048 576 | Closed: 1009 on Node, 4413 on Cloudflare |
| `inboundMessagesPer10s` | 200 | 1 to 100 000 | Closed with 4429 |
| `idleMs` | 90 000 | 1 000 to 86 400 000 | Closed with 4408 |
| `outboundBytes` | 262 144 | 1 024 to 67 108 864 | Closed with 4430. Not enforced on Cloudflare, which does not report it |

| `timings` | Default | Range | What it does |
| --- | --- | --- | --- |
| `recheckMs` | 60 000 | 1 000 to 86 400 000 | The longest time between two checks of a connection |
| `checkTimeoutMs` | 10 000 | 10 to 600 000 | The time limit of one check |
| `checkConcurrency` | 16 | 1 to 1 000 | Checks running at once |
| `coalesceMs` | 50 | 0 to 10 000 | Equal signals within this time are sent once |

The checks are a steady load: connections divided by `recheckMs`, each resolving one caller and authorizing its subscriptions. 10,000
connections at the defaults are about 170 to 210 checks per second. If they take so long that one waits for a whole interval, its
connection is closed. Raise `recheckMs` or `checkConcurrency` before that happens, and watch `live.check.failed`.
