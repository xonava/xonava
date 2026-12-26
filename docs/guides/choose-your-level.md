# Choose your level

You decide how much of Xonava you use. There are three levels:

| Level | You get | You write |
| --- | --- | --- |
| 1. One call | A whole application: routes, permissions, cache, API document, typed client | What you want to serve |
| 2. One endpoint | One handler that does the same checks | The handler's place in your own app |
| 3. One domain | One part, such as the cache or the permissions | Everything around it |

You can mix them. Start at level 1, and move one endpoint down when it needs something special.

This page builds one small endpoint three times: `GET /order-titles`, the titles of the orders the caller may read.

## Declare it

Levels 1 and 2 use the same declaration. You say what the route is, who may call it, and how to get the data:

```ts
import { defineRead } from "@xonava/adapters/http"
import { contractSchema as s, defineRouteContract } from "@xonava/adapters/openapi"

/** GET /order-titles: the titles of the orders this caller may read. `orders` is an entity made with `defineEntity`. */
export const orderTitles = (orders: OrdersEntity) => defineRead({
  contract: defineRouteContract({
    operationId: "orderTitles",
    method: "GET",
    path: "/order-titles",
    output: s.object({ titles: s.array(s.string()) }),
    rateLimited: true,
  }),
  moduleKey: "sales",
  action: "read",
  skipCapabilityCheck: true,
  returns: "plain",
  cache: { reads: [orders], ttlMs: 60_000 },
  rateLimit: { max: 100, timeWindow: "1 minute", consistency: "atomic" },
  async load({ persistence, authorizer }) {
    const { rows } = await persistence.repository<Order>(orders.entity).findMany({ filter: authorizer.buildActionScope("read").filter! })
    return { titles: rows.map((row) => row.title) }
  },
})
```

## Level 1: one call

```ts
import { createApplication, type ApplicationRuntime } from "@xonava/adapters/http"

export function levelOne(runtime: ApplicationRuntime, orders: OrdersEntity) {
  const application = createApplication({
    runtime,
    entities: { orders: { definition: orders, path: "/orders" } },
    reads: { orderTitles: orderTitles(orders) },
  })
  return application.handle // (request: Request) => Promise<Response>
}
```

Give it the runtime once: your login, your database, your cache. You get the five routes of `orders`, your own route, and one function that answers all of them. It takes a standard `Request`, so it works on Node, Bun, Deno, Cloudflare Workers and in Hono, Next.js, Express or Fastify.

[Getting started](getting-started.md) shows a runtime from an empty folder.

## Level 2: one endpoint

```ts
import { bindRoute, createReadHandler } from "@xonava/adapters/http"

export function levelTwo(runtime: ApplicationRuntime, orders: OrdersEntity) {
  const read = orderTitles(orders)
  return createReadHandler(bindRoute(runtime, read), read) // (request: Request) => Promise<Response>
}
```

The handler is the same one level 1 makes. It checks the session, the permission and the rate limit, uses the cache and answers in the same format. Put it in the router you already have.

`bindRoute` adds the route to the runtime, so the framework knows its path and its tenant.

For a route that changes something, use `defineMutation` and `createMutationHandler`. See [custom endpoints](custom-endpoints.md).

## Level 3: one domain

```ts
import { createAccessControl, type AbacPolicy } from "@xonava/core/abac"
import { CacheService } from "@xonava/core/cache"
import { checkRateLimit } from "@xonava/core/rate-limit"
import { InMemoryCacheAdapter, InMemoryRateLimitStore } from "@xonava/adapters/cache"

/** Your own login and your own query. */
export interface Shop {
  user(request: Request): Promise<{ id: string; tenantId: string } | undefined>
  orders(tenantId: string): Promise<{ owner: string; title: string }[]>
  policies: AbacPolicy[]
}

export function levelThree(shop: Shop) {
  const cache = new CacheService({ adapter: new InMemoryCacheAdapter(), defaultTtlMs: 60_000 })
  const store = new InMemoryRateLimitStore()
  const access = createAccessControl({
    catalog: { moduleKey: "sales", actions: ["read"], capabilities: [], fields: { owner: { key: "owner", type: "string", operators: ["equals"] } } },
    policies: shop.policies,
  })

  return async (request: Request): Promise<Response> => {
    const user = await shop.user(request)
    if (!user) return Response.json({ error: "Sign in first" }, { status: 401 })
    const permissions = await access.forSubject({ userId: user.id })
    if (!permissions.can("read")) return Response.json({ error: "Not allowed" }, { status: 403 })
    const { allowed } = await checkRateLimit({ store, key: `titles:${user.tenantId}:${user.id}`, limit: 100, windowMs: 60_000 })
    if (!allowed) return Response.json({ error: "Too many requests" }, { status: 429 })

    // The key names everything the answer depends on. Here that is your job.
    const titles = await cache.getOrSet(`titles:${user.tenantId}:${user.id}`, async () => {
      const rows = await shop.orders(user.tenantId)
      return rows.filter((row) => permissions.canRecord("read", row)).map((row) => row.title)
    }, [`orders:${user.tenantId}`])
    return Response.json({ titles })
  }
}
```

Here you write the handler. The parts do one job each and know nothing of each other. **The order of the checks and the cache key are now yours**: forget the user in the key, and one person sees the titles of another.

[Use one domain on its own](use-one-domain.md) lists every part.

## Which one?

| You have | Take |
| --- | --- |
| A new application | Level 1 |
| An application, and some new routes | Level 2 |
| One route that must answer in its own way | Level 2 for it, level 1 for the rest |
| A job, a script, or another framework | Level 3 |

## Settings of `createApplication`

| Setting | Default | Allowed |
| --- | --- | --- |
| `runtime` | required | The object `CRUD()` takes, without route bindings |
| `entities` | none | `name: { definition, path }` for each entity |
| `entities.<name>.path` | required | Starts with `/`, no parameters: `/orders` |
| `entities.<name>.publicRoutes` | none | `list`, `detail`: open to everyone. The entity must declare `publicRead` |
| `runtime.defaults` | none | Cache, rate limit, page and query settings for all entities. An entity overrides each value. See [Settings](../reference/settings.md) |
| `entities.<name>.update`, `.pagination` | none | As in the runtime of `CRUD()`, for this entity |
| `entities.<name>.examples` | none | Examples for the API document |
| `reads` | none | `name:` what `defineRead` returned |
| `mutations` | none | `name:` what `defineMutation` returned |
| `scopeResolvers` | the only one that fits | The key of the scope resolver for a kind of scope, when several fit |
| `openapi` | no document | `{ title, version, securitySchemes }` and the other options of the API document |

It returns:

| Part | What it is |
| --- | --- |
| `handle` | Answers any request of the application |
| `handlers` | Each handler by its name, to mount it yourself |
| `routes` | The method, the path and the handler of each route, for a server that registers routes one by one |
| `openapi` | The API document, when you asked for one |
| `clientContracts` | `resources` for `createCrudClient` and `operations` for `createOperationClient` |

## Advanced

### Level 1 has no rules of its own

It calls `CRUD()`, `createReadHandler` and `createMutationHandler`, and nothing else decides. A test sends the same requests through level 1 and level 2 and compares the answers, the audit records, the cleared cache tags, the live signals and the counters. So moving an endpoint between the two changes nothing for your callers.

### What stops the application at startup

- Two routes with the same method and path, or two declarations with the same name.
- Two entities with the same `moduleKey`. Their routes and permissions could not be told apart.
- A part that a declaration needs and the runtime does not have: a rate-limit store, an idempotency store, a cache, a flag service, a quota.
- A setting with an unknown name.
- A read or a mutation that was copied or changed after `defineRead` or `defineMutation` checked it.

### How `handle` finds a route

- A fixed part of a path wins over a parameter: `/orders/open` before `/orders/:id`.
- A path nobody serves is a 404. A path without this method is a 405 with an `Allow` header. Both use the error format of the framework.
- `HEAD` is answered as `GET`, without the body.
- A trailing slash is another path: `/orders/` is a 404.
- `handle` matches the whole path. To serve the application under `/api`, put `/api` in the paths, or take the prefix off first.

### Take one endpoint out

Remove it from `reads` and mount the handler of level 2 before `handle`. The declaration does not change, so the API document and the client can still be made from its contract.
