// Source of truth for the code blocks in docs/guides/custom-endpoints.md.
// customEndpointsExample.test.ts runs this module and checks that every ```ts block in the guide appears here verbatim.
import { z } from "zod"
import type { CompiledRouteBinding } from "@xonava/core/bootstrap"
import { orderEntity as orders, type Order } from "../../adapters/src/http/__tests__/liveQueryFixture"

// --8<-- read
import { createFrameworkReadHandler, defineRead, type CrudRuntime } from "@xonava/adapters/http"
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
  routeKey: "ordersByOwner",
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

/** `runtime` is the object you also give to `CRUD()`. */
export const ordersByOwnerHandler = (runtime: CrudRuntime) => createFrameworkReadHandler(runtime, ordersByOwner)
// --8<-- end

// --8<-- cached
export const orderTitles = defineRead({
  contract: defineRouteContract({
    operationId: "orderTitles",
    method: "GET",
    path: "/order-titles",
    output: s.object({ titles: s.array(s.string()) }),
  }),
  routeKey: "orderTitles",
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
import { createFrameworkWriteHandler, type WriteHandlerChanges } from "@xonava/adapters/http"
import { NotFoundError } from "@xonava/core/domain"
import type { VersionedEntityDescriptor } from "@xonava/core/persistence"
import { createUnrestrictedMutationPlan } from "@xonava/core/security"

type Rename = { id: string; title: string; version: number }

export const renameOrderHandler = (runtime: CrudRuntime) => createFrameworkWriteHandler<Rename, { id: string }>({
  ...runtime,
  runtimeCapabilities: { deferredExecution: false, cache: true },
  routeKey: "renameOrder",
  moduleKey: "sales",
  action: "update",
  skipCapabilityCheck: true,
  // After the commit: clear the cached answers of orders, then tell live clients.
  changes: [orders],
  validation: {
    params: z.object({ id: z.string() }).strict(),
    body: z.object({ title: z.string().min(1), version: z.number().int() }).strict(),
  },
  resolveInput: async ({ validated }) => ({ ...(validated.validatedParams as { id: string }), ...(validated.validatedBody as { title: string; version: number }) }),
  definition: {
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
    async execute({ operation, input }) {
      const { persistence, enforceAbac } = operation
      const repository = persistence.repository<Order, string>(orders.entity as VersionedEntityDescriptor<Order>)
      const current = await repository.findById(input.id)
      if (!current) throw new NotFoundError("Order not found")
      // May this caller change the title of this order?
      enforceAbac!.enforce("update", { ...current, title: input.title }, ["title"])
      await repository.update(input.id, { title: input.title }, { optimisticConcurrency: { expectedVersion: input.version } })
      return { id: input.id }
    },
  },
  resolveResourceIdentity: ({ input }) => ({ entity: "Order", id: input.id }),
  // The answer to a retry, when the first attempt committed and then stopped.
  recoverCommittedResponse: async ({ resource }) => ({ id: String(resource.id) }),
})
// --8<-- end

// --8<-- which
/** The ids too, so a client that watches one other order is not told. */
export const changedOrders: WriteHandlerChanges = ({ validated }) => [
  { entity: orders, ids: [(validated.validatedParams as { id: string }).id] },
]
// --8<-- end
// --8<-- bindings
/** Route bindings say how a request reaches a route. Add one for each custom route, next to those of the entity. */
export function withCustomRoutes(runtime: CrudRuntime): CrudRuntime {
  const { requestNormalization } = runtime
  const { list, create } = requestNormalization.routeBindings
  const route = (base: CompiledRouteBinding, routeKey: string, method: string, pathTemplate: string): CompiledRouteBinding =>
    ({ ...base, routeKey, method, pathTemplate, operationKey: `sales.${routeKey}` })
  return {
    ...runtime,
    requestNormalization: {
      ...requestNormalization,
      routeBindings: {
        ...requestNormalization.routeBindings,
        ordersByOwner: route(list!, "ordersByOwner", "GET", "/owners/:owner/orders"),
        orderTitles: route(list!, "orderTitles", "GET", "/order-titles"),
        renameOrder: route(create!, "renameOrder", "POST", "/orders/:id/rename"),
      },
    },
  }
}
// --8<-- end
