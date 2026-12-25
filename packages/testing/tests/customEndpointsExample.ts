// Source of truth for the code blocks in docs/guides/custom-endpoints.md.
// customEndpointsExample.test.ts runs this module and checks that every ```ts block in the guide appears here verbatim.
import { orderEntity as orders, type Order } from "../../adapters/src/http/__tests__/liveQueryFixture"

// --8<-- read
import { bindRoute, createReadHandler, defineRead, type UnboundRuntime } from "@xonava/adapters/http"
import { contractSchema as s, defineRouteContract } from "@xonava/adapters/openapi"
import { Predicate } from "@xonava/core/domain"

const order = s.object({ id: s.string(), title: s.string(), owner: s.string().optional() })

export const ordersByOwner = defineRead({
  contract: defineRouteContract({
    operationId: "ordersByOwner",
    method: "GET",
    path: "/owners/{owner}/orders",
    params: { owner: s.string({ maxLength: 100 }) },
    query: { title: s.string({ maxLength: 100 }).optional() },
    output: s.object({ items: s.array(order) }),
  }),
  moduleKey: "sales",
  action: "read",
  skipCapabilityCheck: true,
  returns: { entity: orders, at: "items" },
  async load({ input, persistence, readScope }) {
    const wanted = [readScope!, Predicate.eq("owner", input.params.owner)]
    if (input.query.title !== undefined) wanted.push(Predicate.eq("title", input.query.title))
    const { rows } = await persistence.repository<Order>(orders.entity).findMany({
      filter: Predicate.and(...wanted),
      pagination: { kind: "offset", page: 1, pageSize: 50 },
    })
    return { items: rows }
  },
})

/** `runtime` is the object you also give to `CRUD()`. `bindRoute` adds the route to it, made from the contract. */
export const ordersByOwnerHandler = (runtime: UnboundRuntime) => createReadHandler(bindRoute(runtime, ordersByOwner), ordersByOwner)
// --8<-- end

// --8<-- cached
export const orderTitles = defineRead({
  contract: defineRouteContract({
    operationId: "orderTitles",
    method: "GET",
    path: "/order-titles",
    output: s.object({ titles: s.array(s.string()) }),
  }),
  moduleKey: "sales",
  action: "read",
  skipCapabilityCheck: true,
  // No record is returned, so there are no field rules to apply. Only `output` limits the answer.
  returns: "plain",
  cache: { ttlMs: 60_000, reads: [orders] },
  async load({ persistence, authorizer }) {
    const { rows } = await persistence.repository<Order>(orders.entity).findMany({ filter: authorizer.buildActionScope("read").filter! })
    return { titles: rows.map((row) => row.title) }
  },
})
// --8<-- end

// --8<-- write
import { createMutationHandler, defineMutation } from "@xonava/adapters/http"
import { NotFoundError } from "@xonava/core/domain"
import type { OperationDefinition } from "@xonava/core/operation"
import type { VersionedEntityDescriptor } from "@xonava/core/persistence"
import { createUnrestrictedMutationPlan } from "@xonava/core/security"

type Rename = { id: string; title: string; version: number }

/** The work itself. */
const renaming: OperationDefinition<Rename, { id: string }> = {
  key: "sales.renameOrder",
  kind: "mutation",
  idempotency: { mode: "required" },
  atomicity: { kind: "standard", mode: "required" },
  authorization: {
    async authorize({ operation: { request } }) {
      if (!request) return { allowed: false, reason: "A signed-in request is required" }
      return { allowed: true, plan: createUnrestrictedMutationPlan({ identity: request.identity, scope: request.scope, writableFields: new Set(["title", "version"]) }) }
    },
  },
  async execute({ operation: { persistence, enforceAbac }, input }) {
    const repository = persistence.repository<Order, string>(orders.entity as VersionedEntityDescriptor<Order>)
    const current = await repository.findById(input.id)
    if (!current) throw new NotFoundError("Order not found")
    // May this caller change the title of this order?
    enforceAbac!.enforce("update", { ...current, title: input.title }, ["title"])
    await repository.update(input.id, { title: input.title }, { optimisticConcurrency: { expectedVersion: input.version } })
    return { id: input.id }
  },
}

export const renameOrder = defineMutation({
  contract: defineRouteContract({
    operationId: "renameOrder",
    method: "POST",
    path: "/orders/{id}/rename",
    params: { id: s.string({ maxLength: 100 }) },
    body: s.object({ title: s.string({ minLength: 1 }), version: s.integer() }),
    output: s.object({ id: s.string() }),
    idempotency: "required",
    errors: { 404: ["NOT_FOUND"] },
  }),
  moduleKey: "sales",
  action: "update",
  skipCapabilityCheck: true,
  toInput: ({ input }) => ({ id: input.params.id, ...input.body }),
  operation: renaming,
  // After the commit: clear the cached answers of orders, then tell live clients.
  changes: [orders],
  // For a retry, when the first attempt committed and then stopped: which record it was, and the answer.
  resource: ({ input }) => ({ entity: "Order", id: input.id }),
  recover: async ({ resource }) => ({ id: String(resource.id) }),
})

export const renameOrderHandler = (runtime: UnboundRuntime) => createMutationHandler(bindRoute(runtime, renameOrder), renameOrder)
// --8<-- end

// --8<-- application
import { createApplication, type ApplicationRuntime } from "@xonava/adapters/http"

export const shop = (runtime: ApplicationRuntime) => createApplication({
  runtime,
  entities: { orders: { definition: orders, path: "/orders" } },
  reads: { ordersByOwner, orderTitles },
  mutations: { renameOrder },
})
// --8<-- end

// --8<-- which
import type { MutationChanges, MutationInput } from "@xonava/adapters/http"

/** The ids too, so a client that watches one other order is not told. */
export const changedOrders: MutationChanges<MutationInput<typeof renameOrder.contract>> = ({ input }) => [
  { entity: orders, ids: [input.params.id] },
]
// --8<-- end

// --8<-- gates
export const limitedTitles = defineRead({
  contract: defineRouteContract({
    operationId: "limitedTitles",
    method: "GET",
    path: "/limited-titles",
    output: s.object({ titles: s.array(s.string()) }),
    rateLimited: true,
    errors: { 404: ["NOT_FOUND"] },
  }),
  flag: { key: "order-titles" },
  quota: { name: "reports", per: "principal" },
  rateLimit: { max: 10, timeWindow: "1 minute", consistency: "atomic" },
  moduleKey: "sales",
  action: "read",
  skipCapabilityCheck: true,
  returns: "plain",
  load: async () => ({ titles: [] }),
})
// --8<-- end
