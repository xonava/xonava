# Permissions on their own

`@xonava/core/abac` answers one question: may this user do this? You give it policies, it gives you decisions. It needs no database, no route and nothing else from the framework.

ABAC means **attribute-based access control**: a decision can look at the user (role, branch) and at the record (owner, status), not only at the role.

```sh
npm install @xonava/core
```

## The smallest example

```ts
import { createAccessControl, evaluatePredicate, type AbacPolicy } from "@xonava/core/abac"

// 1. The catalog: what exists. A policy that names anything else is refused.
const catalog = {
  moduleKey: "orders",
  actions: ["read", "update"],
  capabilities: [],
  fields: {
    id: { key: "id", type: "string" as const, operators: [] },
    ownerId: { key: "ownerId", type: "string" as const, operators: ["equals" as const] },
    status: { key: "status", type: "string" as const, operators: ["equals" as const] },
    email: { key: "email", type: "string" as const, operators: [] },
  },
}

// 2. The policies: clerks read and update their own orders, see a masked email and change only the status.
const always = { logic: "AND" as const, conditions: [] }
const clerkPolicy: AbacPolicy = {
  source: { policyId: "clerk-own-orders", scopeType: "role", scopeRefId: "clerk" },
  moduleKey: "orders",
  effect: "allow",
  priority: 1,
  payload: {
    actions: ["read", "update"],
    capabilities: [],
    conditions: { version: 2, systemScope: { logic: "AND", conditions: [{ field: "ownerId", operator: "equals", userAttr: "user.id" }] }, userFilters: always },
    fieldAccess: { read: { id: "allow", ownerId: "allow", status: "allow", email: "mask" }, write: ["status"] },
  },
}

const access = createAccessControl({ catalog, policies: [clerkPolicy] })

// 3. One user, from your own login.
const ada = await access.forSubject({ userId: "ada", roleId: "clerk" })
const order = { id: "o1", ownerId: "ada", status: "open", email: "ada@shop.test" }
const other = { ...order, id: "o2", ownerId: "bob" }

// May ada read orders at all? This order? That one?
console.log(ada.can("read")) // true
console.log(ada.canRecord("read", order)) // true
console.log(ada.canRecord("read", other)) // false

// Which rows may a list contain?
const scope = ada.scope("read")
console.log([order, other].filter((row) => evaluatePredicate(row, scope)).length) // 1

// What may ada see of this row?
console.log(ada.visible(order).email) // [REDACTED]

// May ada store this change? It throws when not.
ada.assertWrite({ action: "update", existing: order, record: { ...order, status: "packed" }, changedFields: ["status"] })
try {
  ada.assertWrite({ action: "update", existing: order, record: { ...order, ownerId: "bob" }, changedFields: ["ownerId"] })
} catch (error) {
  console.log((error as Error).name) // ForbiddenError
}

// Why?
console.log(ada.explain({ action: "read", record: other }).refusal) // NO_POLICY_MATCHED
```

Nothing is allowed until a policy allows it. When an `allow` and a `deny` of the same priority both match, the `deny` wins. A higher `priority` is looked at first.

## The questions

| Method | Use it | When the answer is no |
| --- | --- | --- |
| `can(action)` | To show a menu, or before a list. It means "for at least some records" | `false` |
| `canRecord(action, record)` | For one record | `false` |
| `scope(action)` | To add the condition to your query | throws `ForbiddenError` |
| `assertWrite({ action, existing, record, changedFields })` | Before you store a change | throws `ForbiddenError` |
| `visible(record)` | On each row, just before you send it | throws `ForbiddenError` |
| `explain({ action, record })` | In a test or a support tool | tells you which policy decided |

## Settings

| Setting | Default | Range |
| --- | --- | --- |
| `catalog` | required | The actions, capabilities and fields of one module |
| `policies` | required | A list, or a function that loads them for a user |
| `mode` | `tenant` | `tenant` for your customers' users, `platform` for your own staff |
| `fields` | the fields of the catalog | The fields an answer may contain; `format` chooses the mask (`email`, `phone`, `date`, `identifier`) |
| `maxEntries` | 64 | A whole number from 1: prepared policy sets kept in memory |

An unknown setting, or a policy that does not fit the catalog, is refused at once.

## Rules for safe use

- Take the user from your verified login, never from the request.
- Pass the policies of **one tenant**. A policy does not name its tenant.
- Call `forSubject` for each request. The result is a snapshot: it does not see a policy that changes later.
- For an update, pass the stored row as `existing`. Otherwise a user could change a record so that a policy no longer matches it. Pass `null` only for a new record.
- Give `visible` the stored row. A changed copy could show fields it should hide.

## Advanced

### Policies from a database

Pass a function. It is asked for every `forSubject`, so a changed policy counts from the next request. Return all policies of the tenant; the ones for other roles are left out for you.

```ts
import { createAccessControl, type AbacPolicy } from "@xonava/core/abac"

const stored: AbacPolicy[] = []
const access = createAccessControl({
  catalog: { moduleKey: "orders", actions: ["read"], capabilities: [], fields: {} },
  policies: async ({ tenantId }) => (tenantId === "t1" ? stored : []),
})
const ada = await access.forSubject({ userId: "ada", roleId: "clerk", tenantId: "t1" })
console.log(ada.can("read")) // false
```

When the function fails, `forSubject` fails. There is no older answer to fall back to.

### Which policies apply

| `scopeType` | Applies to | `scopeRefId` |
| --- | --- | --- |
| `tenant_default` | every user, in `tenant` mode | none |
| `platform_default` | every user, in `platform` mode | none |
| `role`, `user` | the user with this `roleId` or `userId` | required |
| `branch`, `department` | the user with this `branchId` or `departmentId`, in `tenant` mode | required |

A policy that could never apply, such as a role policy without its role, is refused and not skipped: a forgotten `deny` must not disappear. For the same reason the user object accepts only its five known names, and an empty `roleId` is an error. `startsAt` and `endsAt` limit a policy in time.

### Unknown values

A condition on a field that is `null` or missing is neither true nor false. An unknown `allow` grants nothing. An unknown `deny` still applies. Load the fields your policies name, or the answer will be stricter than you expect.

### The scope in SQL

`scope(action)` is plain data: `and`, `or`, `not` and conditions on fields. The adapters turn it into SQL, for example `compileDrizzlePredicate` in `@xonava/adapters/drizzle-pg`. `evaluatePredicate` applies the same condition to a row in memory.

Loading rows and filtering them in memory is fine for a script. For a list with pages, put the scope in the query, or the pages will have gaps.

### Filter and sort on hidden fields

A user who may not see a salary could still sort by it and learn the order. Check the fields a user filters or sorts by:

```ts
import { assertFieldQueryAccess, createAccessControl, resolveFieldQueryDenials } from "@xonava/core/abac"

const access = createAccessControl({
  catalog: { moduleKey: "staff", actions: ["read"], capabilities: [], fields: { name: { key: "name", type: "string", operators: [] }, salary: { key: "salary", type: "number", operators: [] } } },
  policies: [{
    source: { policyId: "names", scopeType: "tenant_default" }, moduleKey: "staff", effect: "allow", priority: 1,
    payload: { actions: ["read"], capabilities: [], conditions: { version: 2, systemScope: { logic: "AND", conditions: [] }, userFilters: { logic: "AND", conditions: [] } }, fieldAccess: { read: { name: "allow" } } },
  }],
})
const { bundle } = await access.forSubject({ userId: "ada" })
const denied = resolveFieldQueryDenials({ policies: bundle.policies, moduleKey: bundle.moduleKey, fields: ["name", "salary"] })
assertFieldQueryAccess({ denied: denied.sort, fields: ["name"], mode: "sort" })
console.log(denied.sort) // [ 'salary' ]
```

### Capabilities and other checks

A **capability** is a permission that is not about a record, such as "export". `ada.authorizer` has `canGlobalCapability`, `canRecordCapability` and a throwing form of every check.

### The same engine as the framework

`createAccessControl` chooses the policies that apply and passes them on. The decisions come from the functions that `CRUD()` routes use. `@xonava/core/domain` exports the same functions, so `ada.bundle` can be passed to any part of the framework. A bundle is accepted only if this package built it: a copy, or one read back from JSON, is refused.

`explain` contains the conditions of your policies. Show it to operators, not to the user who was refused. The full rules are in the [security specification](../spec/security.md).
