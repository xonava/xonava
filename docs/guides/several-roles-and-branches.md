# Several roles and branches per user

A user who manages one branch and only views another needs no "active branch" for access control. Return one policy per
branch and role from your policy provider. Allow policies add up: a list covers every branch the user has a policy for,
and a write is admitted only by a policy that names its action.

```ts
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
```

```ts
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
```

With `manager` in `b1` and `viewer` in `b2`, lists and details cover both branches, updates succeed only in `b1`, and
`b3` is not reachable. The test suite runs exactly this.
