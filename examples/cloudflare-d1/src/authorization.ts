// --8<-- catalog
import { createAbacBundle, defineAbacModule, type AbacPolicy } from "@xonava/core/domain"
import type { FrameworkAdapterDeps } from "@xonava/adapters/server"
import type { AbacPolicyProvider } from "@xonava/core/security"
import type { IdempotencyPort } from "@xonava/core/events"
import { MODULE_KEY } from "./task.js"

export const ACTIONS = ["read", "create", "update", "delete", "complete"]

export const tasksCatalog = defineAbacModule({
  moduleKey: MODULE_KEY,
  actions: ACTIONS,
  capabilities: [],
  // Every field a policy names must be listed here.
  fields: {
    id: { key: "id", type: "identifier", operators: ["equals"] },
    ownerId: { key: "ownerId", type: "identifier", operators: ["equals"] },
    title: { key: "title", type: "string", operators: ["equals"] },
    done: { key: "done", type: "boolean", operators: ["equals"] },
    version: { key: "version", type: "number", operators: ["equals"] },
  },
})
// --8<-- end

// --8<-- policy
// A member may act on a task only when they own it. Nothing else is allowed: a bundle denies by default.
export const ownTasksPolicy: AbacPolicy = {
  source: { policyId: "members-own-tasks", scopeType: "tenant_default" },
  moduleKey: MODULE_KEY,
  effect: "allow",
  priority: 10,
  payload: {
    actions: ACTIONS,
    capabilities: [],
    conditions: {
      version: 2,
      systemScope: {
        logic: "AND",
        conditions: [{ field: "ownerId", operator: "equals", userAttr: "user.id" }],
      },
      userFilters: { logic: "AND", conditions: [] },
    },
  },
}

// In production the provider reads your policy store. It is called on every request.
const policyProvider: AbacPolicyProvider = {
  async resolve() {
    return [ownTasksPolicy]
  },
}

/** The verified bundle for one member of one tenant: policies validated against the catalog and bound to a digest. */
export function tasksBundle(member: { userId: string; tenantId: string }) {
  return createAbacBundle({ provider: policyProvider, mode: "tenant", moduleKey: MODULE_KEY, catalog: tasksCatalog, context: member })
}
// --8<-- end

// --8<-- adapter-deps
export function createAdapterDeps(idempotency: <TResult>() => IdempotencyPort<TResult>): FrameworkAdapterDeps {
  return {
    // Cookie-less bearer sessions need no CSRF check. Add yours if you authenticate with cookies.
    assertValidCsrf: () => undefined,
    // CRUD writes need an Idempotency-Key; the store records the key in the write's own transaction.
    createIdempotencyPort: idempotency,
    async resolveAbacBundle({ moduleKey, context }) {
      if (moduleKey !== MODULE_KEY || context.scope.kind !== "tenant") return null
      // The user comes from the trusted session, never from the request.
      return tasksBundle({ userId: context.identity.subject.id, tenantId: context.scope.tenantId })
    },
    // Entitlements only: which module, actions and capabilities this tenant has. The decision is the bundle's.
    resolveModuleAuthorizationFacts: ({ moduleKey }) => ({
      enabledModuleKeys: [moduleKey],
      enabledModuleActions: { [moduleKey]: ACTIONS },
      enabledModuleCapabilities: {},
    }),
  }
}
// --8<-- end
