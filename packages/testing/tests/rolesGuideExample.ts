// Source of truth for the code blocks in docs/guides/several-roles-and-branches.md.
// documentationExamples.test.ts compiles and runs this module and checks that every ```ts block is in it verbatim.
import { z } from "zod"
import { CRUD, type CrudRuntime } from "@xonava/adapters/http"
import type { FrameworkAdapterDeps } from "@xonava/adapters/server"
import { createAbacBundle, defineAbacModule, type AbacPolicy } from "@xonava/core/domain"
import { defineEntity } from "@xonava/core/entity"
import type { AbacPolicyProvider } from "@xonava/core/security"
import { inMemoryIdempotencyPort } from "./inMemoryIdempotencyPort"
import { MODULE_KEY, ordersRequestNormalization, type VerifiedLogin } from "./ownershipGuideExample"

export type BranchOrder = { id: string; tenantId: string; branchId: string; status: string; version: number }

export const branchOrders = defineEntity<BranchOrder, Record<string, never>, { status: string }, BranchOrder, BranchOrder>({
  moduleKey: MODULE_KEY,
  entity: {
    name: "order",
    primaryKey: "id",
    tenantField: "tenantId",
    versionField: "version",
    fields: { id: { type: "uuid" }, tenantId: { type: "string" }, branchId: { type: "string" }, status: { type: "string" }, version: { type: "number" } },
  },
  entityScope: { kind: "tenant" },
  policy: { skipCapabilityCheck: true },
  cache: false,
  audit: false,
  validation: { idParams: z.object({ id: z.string().uuid() }).strict(), createBody: z.object({}).strict(), updateBody: z.object({ status: z.string() }).strict() },
  routes: { create: false, delete: false },
})

// --8<-- policies
export const branchOrdersCatalog = defineAbacModule({
  moduleKey: MODULE_KEY,
  actions: ["read", "update"],
  capabilities: [],
  fields: {
    id: { key: "id", type: "identifier", operators: ["equals"] },
    branchId: { key: "branchId", type: "identifier", operators: ["equals"] },
    status: { key: "status", type: "string", operators: ["equals"] },
    version: { key: "version", type: "number", operators: ["equals"] },
  },
})

export type Membership = { branchId: string; role: "manager" | "viewer" }

const ACTIONS: Record<Membership["role"], string[]> = { manager: ["read", "update"], viewer: ["read"] }

/** One policy per branch and role, with the branch as a fixed value. */
export function branchPolicy({ branchId, role }: Membership): AbacPolicy {
  return {
    source: { policyId: `${role}-${branchId}`, scopeType: "tenant_default" },
    moduleKey: MODULE_KEY,
    effect: "allow",
    priority: 10,
    payload: {
      actions: ACTIONS[role],
      capabilities: [],
      conditions: {
        version: 2,
        systemScope: { logic: "AND", conditions: [{ field: "branchId", operator: "equals", value: branchId }] },
        userFilters: { logic: "AND", conditions: [] },
      },
    },
  }
}
// --8<-- end

// --8<-- provider
export function createBranchAdapterDeps(membershipsOf: (userId: string, tenantId: string) => Promise<Membership[]>): FrameworkAdapterDeps {
  return {
    assertValidCsrf: () => undefined,
    createIdempotencyPort: inMemoryIdempotencyPort, // use your database's store in production
    async resolveAbacBundle({ moduleKey, context }) {
      if (context.scope.kind !== "tenant") return null
      const userId = context.identity.subject.id
      const tenantId = context.scope.tenantId
      const provider: AbacPolicyProvider = {
        async resolve() {
          return (await membershipsOf(userId, tenantId)).map(branchPolicy)
        },
      }
      return createAbacBundle({ provider, mode: "tenant", moduleKey, catalog: branchOrdersCatalog, context: { userId, tenantId } })
    },
    resolveModuleAuthorizationFacts: ({ moduleKey }) => ({
      enabledModuleKeys: [moduleKey],
      enabledModuleActions: { [moduleKey]: ["read", "update"] },
      enabledModuleCapabilities: {},
    }),
  }
}
// --8<-- end

export function createBranchOrderHandlers(
  runtime: Pick<CrudRuntime, "createPersistence" | "getCacheAdapter">,
  membershipsOf: (userId: string, tenantId: string) => Promise<Membership[]>,
  verifyLogin: (request: Request) => Promise<VerifiedLogin | undefined>,
) {
  return CRUD(branchOrders, {
    adapterDeps: createBranchAdapterDeps(membershipsOf),
    requestNormalization: ordersRequestNormalization(verifyLogin),
    scope: { scope: "tenant" },
    createPersistence: runtime.createPersistence,
    getCacheAdapter: runtime.getCacheAdapter,
  })
}
