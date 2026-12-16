// The fixture application whose OpenAPI document verifyOpenApiBaseline.mjs holds to the committed baseline: two CRUD modules built
// from the built packages, with every route kind, an authenticated surface, optimistic concurrency, search and rate limits. Changing the
// framework's generated contract changes this document, and the baseline must change with it.
import { z } from "zod"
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

/** @param {{ generateOpenApiDocument: Function }} library `@xonava/adapters/openapi` */
export function generateFixtureDocument(library) {
  const all = ["list", "detail", "create", "update", "delete"]
  const orders = { definition: entity("shop.orders", "order"), routeBindings: bindings("/orders", "shop.orders", all), scope: { scope: "tenant" } }
  const catalog = {
    definition: entity("shop.catalog", "product", { routes: { create: false, update: false, delete: false } }),
    routeBindings: bindings("/catalog", "shop.catalog", ["list", "detail"]),
    scope: { scope: "tenant" },
  }
  return library.generateOpenApiDocument({ resources: [orders, catalog] }, {
    title: "Fixture API",
    version: "1.0.0",
    description: "The contract the OpenAPI baseline check holds the framework to.",
    servers: [{ url: "https://api.example.test", description: "fixture" }],
    securitySchemes: { session: { type: "apiKey", in: "cookie", name: "sid" } },
  })
}
