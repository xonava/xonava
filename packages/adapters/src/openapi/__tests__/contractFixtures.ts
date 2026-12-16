import { contractSchema as s } from "../contractSchema"
import { defineRouteContract } from "../routeContract"

const ID = "00000000-0000-4000-8000-000000000001"
export const WAREHOUSE_ID = "00000000-0000-4000-8000-0000000000aa"

/** A versioned, idempotent write with a path parameter, a body, declared errors and examples. */
export const assignWarehouse = defineRouteContract({
  operationId: "shop.orders.assignWarehouse",
  method: "POST",
  path: "/orders/{id}/assign-warehouse",
  summary: "Assign a warehouse to an order",
  tags: ["order"],
  params: { id: s.uuid() },
  body: s.object({ warehouseId: s.uuid(), note: s.string({ maxLength: 200 }).nullable().optional() }),
  output: s.object({ id: s.uuid(), warehouseId: s.uuid(), version: s.integer({ minimum: 0 }) }),
  errors: { 404: ["ORDER_NOT_FOUND"], 400: ["WAREHOUSE_INACTIVE"] },
  idempotency: "required",
  versioned: true,
  rateLimited: true,
  routeKey: "orders.assignWarehouse",
  examples: [{ name: "assign", summary: "Assign", request: { params: { id: ID }, body: { warehouseId: WAREHOUSE_ID } }, response: { id: ID, warehouseId: WAREHOUSE_ID, version: 2 } }],
})

/** A read with an optional and a required query parameter. */
export const warehouseOptions = defineRouteContract({
  operationId: "shop.orders.warehouseOptions",
  method: "GET",
  path: "/orders/warehouse-options",
  query: { q: s.string({ maxLength: 50 }).optional(), limit: s.integer({ minimum: 1, maximum: 100 }) },
  output: s.object({ items: s.array(s.object({ id: s.uuid(), label: s.string() })), truncated: s.boolean() }),
  examples: [{ name: "first", request: { query: { q: "north", limit: 5 } }, response: { items: [{ id: WAREHOUSE_ID, label: "North" }], truncated: false } }],
})

/** A public read with no input. */
export const health = defineRouteContract({
  operationId: "shop.health",
  method: "GET",
  path: "/health",
  exposure: "public",
  output: s.object({ status: s.enum(["ok", "degraded"]) }),
})

/** A write whose idempotency key the server derives: no header, no key in the result. */
export const archive = defineRouteContract({
  operationId: "shop.orders.archive",
  method: "POST",
  path: "/orders/{id}/archive",
  params: { id: s.uuid() },
  output: s.object({ archived: s.boolean() }),
  successStatus: 202,
  idempotency: "derived",
})
