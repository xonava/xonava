// The fixture application whose OpenAPI document verifyOpenApiBaseline.mjs holds to the committed baseline: two CRUD modules built
// from the built packages, with every route kind, an authenticated surface, optimistic concurrency, search and rate limits. Changing the
// framework's generated contract changes this document, and the baseline must change with it.
import { z } from "zod"
import { createAnonymousPrincipal, defineAbacModule } from "@xonava/core/domain"
import { defineEntity } from "@xonava/core/entity"

const FIELDS = {
  id: { type: "uuid" },
  tenantId: { type: "string" },
  name: { type: "string" },
  status: { type: "enum", enumValues: ["open", "closed"] },
  quantity: { type: "integer" },
  price: { type: "decimal", precision: 10, scale: 2 },
  placedAt: { type: "datetime" },
  note: { type: "string", nullable: true },
  version: { type: "number" },
}

const ACTIONS = { list: "GET", detail: "GET", create: "POST", update: "PATCH", delete: "DELETE" }

function bindings(path, moduleKey, actions) {
  return Object.fromEntries(actions.map((action) => {
    const item = action === "detail" || action === "update" || action === "delete"
    return [action, {
      routeKey: `route.${action}`, definitionVersion: 1, transport: "http", method: ACTIONS[action],
      pathTemplate: item ? `${path}/:id` : path, exposure: "authenticated", operationKey: `${moduleKey}.${action}`,
      scopeResolution: { kind: "fixed", scope: { kind: "platform", platformKey: "fixture" } },
      anonymousPrincipal: { allowed: false }, inputPolicy: {}, outputPolicy: {},
      mutation: action === "list" || action === "detail" ? { allowed: false } : { allowed: true },
      authorizationPlanKey: "policy",
    }]
  }))
}

/** A route compiled `public`: anonymous, with the scope taken from a compiled resolver. */
function publicBindings(path, moduleKey, actions) {
  return Object.fromEntries(actions.map((action) => [action, {
    routeKey: `public.${action}`, definitionVersion: 1, transport: "http", method: ACTIONS[action],
    pathTemplate: action === "detail" ? `${path}/:id` : path, exposure: "public", operationKey: `${moduleKey}.${action}`,
    scopeResolution: { kind: "resolver", resolverKey: "directory", allowedTargetKinds: ["tenant"] },
    anonymousPrincipal: { allowed: true, principal: createAnonymousPrincipal() }, inputPolicy: {}, outputPolicy: {},
    mutation: { allowed: false }, authorizationPlanKey: "policy",
  }]))
}

const PUBLIC_POLICY = {
  source: { policyId: "published", scopeType: "tenant_default" }, moduleKey: "shop.articles", effect: "allow", priority: 1,
  payload: { actions: ["read"], capabilities: [], conditions: { version: 2, systemScope: { logic: "AND", conditions: [{ field: "status", operator: "equals", value: "open" }] }, userFilters: { logic: "AND", conditions: [] } } },
}

function entity(moduleKey, name, overrides = {}) {
  return defineEntity({
    moduleKey,
    entity: { name, primaryKey: "id", tenantField: "tenantId", versionField: "version", fields: FIELDS },
    entityScope: { kind: "tenant" },
    policy: { skipCapabilityCheck: true },
    cache: false,
    audit: false,
    validation: { createBody: z.object({}), updateBody: z.object({}) },
    searchableColumns: ["name"],
    filterableColumns: ["status", "quantity"],
    sortableColumns: ["name", "quantity"],
    ...overrides,
  })
}

const ID = "00000000-0000-4000-8000-000000000001"

/** Declared operations: a versioned idempotent write, and a read with query parameters and examples. */
function operations(library) {
  const s = library.contractSchema
  const assignWarehouse = library.defineRouteContract({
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
    examples: [{ name: "assign", request: { params: { id: ID }, body: { warehouseId: ID } }, response: { id: ID, warehouseId: ID, version: 2 } }],
  })
  const warehouseOptions = library.defineRouteContract({
    operationId: "shop.orders.warehouseOptions",
    method: "GET",
    path: "/orders/warehouse-options",
    query: { q: s.string({ maxLength: 50 }).optional(), limit: s.integer({ minimum: 1, maximum: 100 }) },
    output: s.object({ items: s.array(s.object({ id: s.uuid(), label: s.string() })), truncated: s.boolean() }),
    examples: [{ name: "first", request: { query: { q: "north", limit: 5 } }, response: { items: [{ id: ID, label: "North" }], truncated: false } }],
  })
  return [{ contract: assignWarehouse }, { contract: warehouseOptions }]
}

/** @param {{ generateOpenApiDocument: Function }} library `@xonava/adapters/openapi` (with defineRouteContract and contractSchema) */
export function generateFixtureDocument(library) {
  const all = ["list", "detail", "create", "update", "delete"]
  const orders = { definition: entity("shop.orders", "order"), routeBindings: bindings("/orders", "shop.orders", all), scope: { scope: "tenant" } }
  const catalog = {
    definition: entity("shop.catalog", "product", { routes: { create: false, update: false, delete: false } }),
    routeBindings: bindings("/catalog", "shop.catalog", ["list", "detail"]),
    scope: { scope: "tenant" },
  }
  // A public list: an anonymous policy, an explicit projection and query limits; nothing else of the entity is documented for it.
  const rateLimit = { max: 60, timeWindow: "1 minute", consistency: "best-effort" }
  const articles = {
    definition: entity("shop.articles", "article", {
      routes: { detail: false, create: false, update: false, delete: false },
      rateLimit: { list: rateLimit },
      publicRead: {
        catalog: defineAbacModule({ moduleKey: "shop.articles", actions: ["read"], capabilities: [], fields: { status: { key: "status", type: "string", operators: ["equals"] } } }),
        list: { policies: [PUBLIC_POLICY], fields: ["id", "name", "quantity"], limits: { maxPageSize: 25, maxOffset: 100, maxPredicateNodes: 8, maxSortFields: 2 } },
      },
      searchableColumns: undefined,
    }),
    routeBindings: publicBindings("/articles", "shop.articles", ["list"]),
    scope: { scope: "tenant" },
  }
  return library.generateOpenApiDocument({ resources: [orders, catalog, articles], operations: operations(library) }, {
    title: "Fixture API",
    version: "1.0.0",
    description: "The contract the OpenAPI baseline check holds the framework to.",
    servers: [{ url: "https://api.example.test", description: "fixture" }],
    securitySchemes: { session: { type: "apiKey", in: "cookie", name: "sid" } },
  })
}
