import { z } from "zod"
import { createAnonymousPrincipal } from "@xonava/core/domain"
import type { CompiledRouteBinding } from "@xonava/core/bootstrap"
import { defineEntity, type EntityDefinitionInput } from "@xonava/core/entity"
import type { FieldDescriptor } from "@xonava/core/persistence"
import type { CrudRouteBindings } from "../../server"
import type { OpenApiCompiledInput, OpenApiCrudResource, OpenApiOptions } from "../types"

export const OPTIONS: OpenApiOptions = {
  title: "Example API",
  version: "1.2.3",
  securitySchemes: { session: { type: "apiKey", in: "cookie", name: "sid" } },
}

type Action = "list" | "detail" | "create" | "update" | "delete"
const METHODS: Record<Action, string> = { list: "GET", detail: "GET", create: "POST", update: "PATCH", delete: "DELETE" }

export function binding(action: Action, path: string, overrides: Partial<CompiledRouteBinding> = {}, moduleKey = "shop.orders"): CompiledRouteBinding {
  const item = action === "detail" || action === "update" || action === "delete"
  const exposure = overrides.exposure ?? "authenticated"
  return {
    routeKey: `route.${action}`,
    definitionVersion: 1,
    transport: "http",
    method: METHODS[action],
    pathTemplate: item ? `${path}/:id` : path,
    exposure,
    operationKey: `${moduleKey}.${action}`,
    scopeResolution: { kind: "fixed", scope: { kind: "platform", platformKey: "test" } },
    anonymousPrincipal: exposure === "public" ? { allowed: true, principal: createAnonymousPrincipal() } : { allowed: false },
    inputPolicy: {}, outputPolicy: {},
    mutation: action === "list" || action === "detail" ? { allowed: false } : { allowed: true, idempotencyRequirement: "optional" },
    authorizationPlanKey: "policy",
    ...overrides,
  }
}

export function bindings(path: string, actions: readonly Action[] = ["list", "detail", "create", "update", "delete"], overrides: Partial<Record<Action, Partial<CompiledRouteBinding>>> = {}, moduleKey = "shop.orders"): CrudRouteBindings {
  return Object.fromEntries(actions.map((action) => [action, binding(action, path, overrides[action], moduleKey)]))
}

export const FIELDS = {
  id: { type: "uuid" },
  tenantId: { type: "string" },
  name: { type: "string" },
  status: { type: "enum", enumValues: ["open", "closed"] },
  quantity: { type: "integer" },
  score: { type: "number" },
  active: { type: "boolean" },
  note: { type: "string", nullable: true },
  price: { type: "decimal", precision: 10, scale: 2 },
  placedAt: { type: "datetime" },
  due: { type: "date", nullable: true },
  meta: { type: "json", nullable: true },
  kind: { type: "enum", enumValues: ["a", "b"], nullable: true },
  version: { type: "number" },
} as const satisfies Record<string, FieldDescriptor>

export type Row = { [K in keyof typeof FIELDS]: unknown }

export function orderInput(overrides: Partial<EntityDefinitionInput<Row, unknown, unknown>> = {}): EntityDefinitionInput<Row, unknown, unknown> {
  return {
    moduleKey: "shop.orders",
    entity: { name: "order", primaryKey: "id", tenantField: "tenantId", versionField: "version", fields: FIELDS as never },
    entityScope: { kind: "tenant" },
    policy: { skipCapabilityCheck: true },
    cache: false,
    audit: false,
    validation: { createBody: z.object({}), updateBody: z.object({}) },
    searchableColumns: ["name"],
    filterableColumns: ["status", "quantity"],
    sortableColumns: ["name", "quantity"],
    ...overrides,
  }
}

export function resource(overrides: Partial<OpenApiCrudResource> & { input?: Partial<EntityDefinitionInput<Row, unknown, unknown>>; path?: string } = {}): OpenApiCrudResource {
  const { input, path = "/orders", ...rest } = overrides
  const definition = overrides.definition ?? defineEntity(orderInput(input))
  return { definition, routeBindings: bindings(path), scope: { scope: "tenant" }, ...rest }
}

export function compiled(...resources: OpenApiCrudResource[]): OpenApiCompiledInput {
  return { resources }
}
