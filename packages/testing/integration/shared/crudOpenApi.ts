import { z } from "zod"
import type { CompiledRouteBinding, CompiledScopeResolverBinding } from "@xonava/core/bootstrap"
import { createAnonymousPrincipal, evaluatePredicate, type ExecutionScope, type PredicateNode } from "@xonava/core/domain"
import { defineEntity } from "@xonava/core/entity"
import type { IdempotencyPort, TransactionalIdempotencyPort } from "@xonava/core/events"
import type { EntityDescriptor, PersistenceProvider } from "@xonava/core/persistence"
import { createVerifiedScopeResolution } from "@xonava/core/security"
import { CRUD } from "../../../adapters/src/http/crud.js"
import { createFetchCrudRouter } from "../../../adapters/src/fetch/index.js"
import type { OpenApiCompiledInput, OpenApiCrudResource } from "../../../adapters/src/openapi/index.js"
import type { FrameworkRequestNormalization } from "../../../adapters/src/server/index.js"
import { allowAllAbacBundle, allowAllModuleFacts, trustedSession } from "../../../adapters/src/http/__tests__/canonicalRequest.js"
import type { OpenApiHarnessFixture } from "../../src/openapi/index.js"

/**
 * A representative CRUD application for the OpenAPI behaviour check: an authenticated, tenant-scoped, versioned "widget" resource
 * with every route and a required Idempotency-Key, behind the real Fetch router.
 */
export type WidgetRow = { id: string; tenantId: string; name: string; status: string; quantity: number; active: boolean; note: string | null; version: number }

const widgetFields = {
  id: { type: "uuid" }, tenantId: { type: "string" }, name: { type: "string" }, status: { type: "enum", enumValues: ["open", "closed"] },
  quantity: { type: "integer" }, active: { type: "boolean" }, note: { type: "string", nullable: true }, version: { type: "number" },
} as const

export const widgetDescriptor: EntityDescriptor<WidgetRow> = { name: "widget", primaryKey: "id", tenantField: "tenantId", versionField: "version", fields: widgetFields }

export const SESSION_HEADER = "x-test-session"
export const TENANT = "tenant-1"
const writable = { name: z.string().min(1), status: z.enum(["open", "closed"]), quantity: z.number().int(), active: z.boolean(), note: z.string().nullable() }
const widgetCreateBody = z.object({ ...writable, note: writable.note.optional() })
const widgetUpdateBody = z.object(writable).partial()

const methods = { list: "GET", detail: "GET", create: "POST", update: "PATCH", delete: "DELETE" } as const
export function binding(moduleKey: string, prefix: string, action: keyof typeof methods, path: string, exposure: "authenticated" | "public"): CompiledRouteBinding {
  const item = action === "detail" || action === "update" || action === "delete"
  return Object.freeze({
    routeKey: `${prefix}.${action}`, definitionVersion: 1, transport: "http" as const, method: methods[action], pathTemplate: item ? `${path}/:id` : path, exposure,
    operationKey: `${moduleKey}.${action}`,
    scopeResolution: exposure === "public"
      ? { kind: "resolver" as const, resolverKey: "directory", allowedTargetKinds: ["tenant" as const] }
      : { kind: "fixed" as const, scope: { kind: "tenant", tenantId: TENANT } as ExecutionScope },
    anonymousPrincipal: exposure === "public" ? { allowed: true as const, principal: createAnonymousPrincipal() } : { allowed: false as const },
    inputPolicy: {}, outputPolicy: {},
    mutation: action === "list" || action === "detail" ? { allowed: false as const } : { allowed: true as const },
    authorizationPlanKey: "policy",
  })
}

export function normalization(routeBindings: FrameworkRequestNormalization["routeBindings"], moduleKey: string): FrameworkRequestNormalization {
  const session = trustedSession({ kind: "tenant", tenantId: TENANT })
  const directory: CompiledScopeResolverBinding = {
    key: "directory", definitionVersion: 1, allowedTargetKinds: ["tenant"],
    resolver: { key: "directory", resolve: async () => createVerifiedScopeResolution("directory", { kind: "tenant", tenantId: TENANT }) },
  }
  return Object.freeze({
    routeBindings,
    resolverBindings: new Map([["directory", directory]]),
    // A session exists only for a request that carries the session header.
    resolveTrustedSession: async ({ request }: { request: Request }) => request.headers.get(SESSION_HEADER) === "ok" ? session : undefined,
    resolveAdmissionEvidence: async () => Object.freeze({
      grantId: `grant-${moduleKey}`, purpose: "openapi-test", reason: "test fixture", issuedAt: "2026-09-10T00:00:00.000Z",
      policy: Object.freeze({ policyKey: "policy", policyVersion: 1, policyDigest: "digest", evaluatedAt: "2026-09-10T00:00:00.000Z", authorizationModel: "continuous" as const }),
    }),
  })
}

export interface CrudOpenApiDriver {
  /** The persistence provider: its registry maps the "widget" descriptors to tables. */
  provider(): PersistenceProvider
  /** Defaults to a transactional port that accepts every key (no replay), for providers without a real store. */
  idempotencyPort?(): IdempotencyPort<unknown>
  /** Called after a create has committed, once per create the handler really executed (never for a replay). */
  onCreateCommitted?(): void
}

const acceptingPort: TransactionalIdempotencyPort<unknown> = {
  acquire: async () => ({ outcome: "acquired" as const, token: "token" }),
  renew: async () => undefined,
  complete: async () => undefined,
  markCommittedInTransaction: async () => undefined,
}

export function buildCrudOpenApiApp(driver: CrudOpenApiDriver) {
  const adapterDeps = {
    assertValidCsrf: () => undefined,
    resolveModuleAuthorizationFacts: allowAllModuleFacts,
    resolveAbacBundle: ({ moduleKey }: { moduleKey: string }) => allowAllAbacBundle(moduleKey),
    createIdempotencyPort: () => (driver.idempotencyPort?.() ?? acceptingPort) as never,
  }
  const base = { adapterDeps, createPersistence: () => driver.provider(), getCacheAdapter: () => Promise.reject(new Error("cache is disabled")) }

  const widgetBindings = Object.freeze(Object.fromEntries((["list", "detail", "create", "update", "delete"] as const).map((action) => [action, binding("openapi.widgets", "widgets", action, "/widgets", "authenticated")])))
  const widget = defineEntity<WidgetRow, z.infer<typeof widgetCreateBody>, z.infer<typeof widgetUpdateBody>>({
    moduleKey: "openapi.widgets", entity: widgetDescriptor, entityScope: { kind: "tenant" }, policy: { skipCapabilityCheck: true }, cache: false, audit: false,
    validation: { createBody: widgetCreateBody, updateBody: widgetUpdateBody },
    searchableColumns: ["name"], filterableColumns: ["status", "quantity", "active"], sortableColumns: ["name", "quantity"],
    listDefaults: { sortColumn: "name" },
    ...(driver.onCreateCommitted === undefined ? {} : { crud: { create: { afterCommit: () => { driver.onCreateCommitted!(); return Promise.resolve() } } } }),
  })
  const widgetScope = { scope: "tenant" } as const
  const widgetHandlers = CRUD(widget, { ...base, requestNormalization: normalization(widgetBindings, "openapi.widgets"), scope: widgetScope } as never)
  const resources: OpenApiCrudResource[] = [{ definition: widget, routeBindings: widgetBindings, scope: widgetScope }]
  const mounts: Record<string, typeof widgetHandlers> = { "/widgets": widgetHandlers }
  const fixtures: Record<string, OpenApiHarnessFixture> = {
    "openapi.widgets": { create: { name: "first", status: "open", quantity: 3, active: true }, update: { name: "renamed", quantity: 4 } },
  }

  const compiled: OpenApiCompiledInput = { resources }
  return { compiled, fetch: createFetchCrudRouter(mounts as never), fixtures, authenticatedHeaders: { [SESSION_HEADER]: "ok" } }
}

/** A small in-memory persistence provider: enough repository behaviour for the CRUD handlers, with offset paging. */
export function inMemoryCrudProvider(): PersistenceProvider & { rows: Map<string, Record<string, unknown>> } {
  const rows = new Map<string, Record<string, unknown>>()
  const select = (filter?: PredicateNode) => [...rows.values()].filter((row) => !filter || evaluatePredicate(row, filter))
  const repository = {
    findById: async (id: string) => rows.get(id) ?? null,
    findOneWhere: async (filter: PredicateNode) => select(filter)[0] ?? null,
    countUpTo: async (filter: PredicateNode | undefined, limit: number) => Math.min(select(filter).length, limit),
    findMany: async (options: { filter?: PredicateNode; pagination?: { page?: number; pageSize?: number } } = {}) => {
      const all = select(options.filter)
      const page = options.pagination?.page ?? 1
      const pageSize = options.pagination?.pageSize ?? 10
      return { rows: all.slice((page - 1) * pageSize, page * pageSize), rowCount: all.length, page, pageSize }
    },
    insert: async (data: Record<string, unknown>) => { rows.set(String(data.id), { ...data }); return { ...data } },
    updateOneWhereReturning: async (filter: PredicateNode, patch: Record<string, unknown>) => {
      const current = select(filter)[0]
      if (!current) return null
      const updated: Record<string, unknown> = { ...current, ...patch, version: Number(current.version) + 1 }
      rows.set(String(updated.id), updated)
      return { ...updated }
    },
    update: async (id: string, patch: Record<string, unknown>) => ({ ...rows.get(id), ...patch }),
    delete: async (id: string) => { rows.delete(id) },
    deleteWhere: async (filter: PredicateNode) => {
      const matches = select(filter)
      for (const row of matches) rows.delete(String(row.id))
      return { deletedCount: matches.length }
    },
  }
  const persistence = {
    dialect: "memory",
    capabilities: { interactiveTransactions: true, atomicBatch: false, returningInsert: true, readSessions: false, jsonQueries: false, exactDecimal: false, persistentConnection: false, maxPageSize: 100 },
    repository: () => repository,
    runInTransaction: async (work: (provider: PersistenceProvider) => Promise<unknown>) => work(persistence as never),
    rows,
  }
  return persistence as never
}
