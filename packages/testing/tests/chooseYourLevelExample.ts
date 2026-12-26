// Source of truth for the code blocks in docs/guides/choose-your-level.md.
// chooseYourLevelExample.test.ts runs this module and checks that every ```ts block in the guide appears here verbatim.
import type { Order } from "../../adapters/src/http/__tests__/liveQueryFixture"
import type { ordersWith } from "../../adapters/src/http/__tests__/applicationFixture"

// --8<-- declare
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
// --8<-- end
type OrdersEntity = ReturnType<typeof ordersWith>

// --8<-- one
import { createApplication, type ApplicationRuntime } from "@xonava/adapters/http"

export function levelOne(runtime: ApplicationRuntime, orders: OrdersEntity) {
  const application = createApplication({
    runtime,
    entities: { orders: { definition: orders, path: "/orders" } },
    reads: { orderTitles: orderTitles(orders) },
  })
  return application.handle // (request: Request) => Promise<Response>
}
// --8<-- end

// --8<-- two
import { bindRoute, createReadHandler } from "@xonava/adapters/http"

export function levelTwo(runtime: ApplicationRuntime, orders: OrdersEntity) {
  const read = orderTitles(orders)
  return createReadHandler(bindRoute(runtime, read), read) // (request: Request) => Promise<Response>
}
// --8<-- end

// --8<-- three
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
// --8<-- end
