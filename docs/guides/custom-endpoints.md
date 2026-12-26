# Custom endpoints

`CRUD()` gives an entity its list, detail, create, update and delete routes. Sooner or later you need a route of your own: "the orders of this person", "rename an order", "a dashboard".

Two wrappers build such a route. You write the part that is yours, the query or the change. The wrapper does the rest, in the same way `CRUD()` does it.

| You want | Use | You write |
|---|---|---|
| A route that reads | `defineRead`, then `createReadHandler` | `load`: get the data |
| A route that changes something | `defineMutation`, then `createMutationHandler` | an operation: make the change |

Both take the same `runtime` object you give to `CRUD()`, so nothing is set up twice. Both are used in the same way: `(runtime, declaration)`. [Choose your level](choose-your-level.md) shows the one call that serves them all.

In the examples, `orders` is an entity made with `defineEntity` ([getting started](getting-started.md)).

## A custom read

```ts
import { bindRoute, createReadHandler, defineRead, type UnboundRuntime } from "@xonava/adapters/http"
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

/** `runtime` is the object you also give to `CRUD()`. `bindRoute` adds the route to it, made from the contract. */
export const ordersByOwnerHandler = (runtime: UnboundRuntime) => createReadHandler(bindRoute(runtime, ordersByOwner), ordersByOwner)
```

What happens on each request, in this order:

1. The path and query are checked against the contract. A wrong or unknown parameter is a 400.
2. The session is read. No session is a 401.
3. The permission is checked: `moduleKey` and `action`. No permission is a 403.
4. The feature flag is checked, if you set one. Off is a 404.
5. The rate limit is counted, if you set one. Too many is a 429.
6. The quota is counted, if you set one. Used up is a 429.
7. `load` runs. Its `persistence` can only read, and only in the caller's tenant (the customer whose data this is).
8. The **field rules** of the entity in `returns` are applied: a field this caller may not see is hidden or masked, as on the entity's own list.
9. Only what `output` declares is sent.

`readScope` is the filter for "the rows this caller may read". Always add it. If you forget it and a row slips through that the caller may not read, the request fails; the row is not sent.

Return the rows as the database gives them. Do not pick fields in `load`: the rules may need a field you left out, and `output` already removes what you do not declare.

### Say what you return

`returns` must be there. There is no default, because a wrong guess would show hidden fields.

| `returns` | Meaning |
|---|---|
| `{ entity: orders, at: "items" }` | The records are in the property `items`: one record or a list |
| `{ entity: orders, at: "$" }` | The whole answer is the record, or the list |
| `"plain"` | The answer shows no entity's record: a count, a total, a list of labels. **No field rules are applied** |

### Cache the answer

A read is not cached unless you ask for it:

```ts
export const orderTitles = defineRead({
  contract: defineRouteContract({
    operationId: "orderTitles",
    method: "GET",
    path: "/order-titles",
    output: s.object({ titles: s.array(s.string()) }),
  }),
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
```

`reads` lists **every entity `load` reads**. A write to one of them clears the answer. That holds for the entity's own routes, for a custom write with `changes`, and for `invalidateEntityCache`. **A write to an entity you did not list clears nothing**, and the old answer stays until `ttlMs` is over.

You do not build a key. The framework keeps answers apart by tenant, by permissions, by caller and by input.

### Settings of `defineRead`

| Setting | Default | Allowed |
|---|---|---|
| `contract` | required | A `GET` contract with a JSON output, for signed-in callers |
| `moduleKey`, `action` | required | The module and the action the caller must be allowed |
| `skipCapabilityCheck` or `customCapabilityKey` | one is required | `true`, or the name of a capability |
| `returns` | required | See above |
| `load` | required | A function |
| `maxRows` | `100` | 1 to 10,000. The most items any list in the answer may have. More is an error, never a shortened list |
| `rateLimit` | none | As on an entity. Say `rateLimited: true` in the contract too |
| `rateLimit.key` | the caller and their address | A function that returns the text to count by |
| `flag` | none | See [Flag and quota](#flag-and-quota) |
| `quota` | none | See [Flag and quota](#flag-and-quota) |
| `audit` | none | `{ resource: "orders" }` records each successful read |
| `consistency` | none | See [Advanced](#read-from-a-replica-or-the-primary) |
| `cache.reads` | required with `cache` | At least one entity whose own cache is not `false` |
| `cache.ttlMs` | the cache's default | 1 or more, in milliseconds |
| `cache.maxEntryBytes` | no limit | 1 or more. A larger answer is sent but not stored |
| `cache.shareAcrossCallers` | `false` | See [Advanced](#share-answers-between-callers) |

A setting that is missing, misspelled or out of range is refused when the application starts, with the change that fixes it.

## A custom write

```ts
import { createMutationHandler, defineMutation } from "@xonava/adapters/http"
import { NotFoundError } from "@xonava/core/domain"
import type { OperationDefinition } from "@xonava/core/operation"
import type { VersionedEntityDescriptor } from "@xonava/core/persistence"
import { createUnrestrictedMutationPlan } from "@xonava/core/security"

type Rename = { id: string; title: string; version: number }

/** The work itself. */
const renaming: OperationDefinition<Rename, { id: string }> = {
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
  async execute({ operation: { persistence, enforceAbac }, input }) {
    const repository = persistence.repository<Order, string>(orders.entity as VersionedEntityDescriptor<Order>)
    const current = await repository.findById(input.id)
    if (!current) throw new NotFoundError("Order not found")
    // May this caller change the title of this order?
    enforceAbac!.enforce("update", { ...current, title: input.title }, ["title"])
    await repository.update(input.id, { title: input.title }, { optimisticConcurrency: { expectedVersion: input.version } })
    return { id: input.id }
  },
}

export const renameOrder = defineMutation({
  contract: defineRouteContract({
    operationId: "renameOrder",
    method: "POST",
    path: "/orders/{id}/rename",
    params: { id: s.string({ maxLength: 100 }) },
    body: s.object({ title: s.string({ minLength: 1 }), version: s.integer() }),
    output: s.object({ id: s.string() }),
    idempotency: "required",
    errors: { 404: ["NOT_FOUND"] },
  }),
  moduleKey: "sales",
  action: "update",
  skipCapabilityCheck: true,
  toInput: ({ input }) => ({ id: input.params.id, ...input.body }),
  operation: renaming,
  // After the commit: clear the cached answers of orders, then tell live clients.
  changes: [orders],
  // For a retry, when the first attempt committed and then stopped: which record it was, and the answer.
  resource: ({ input }) => ({ entity: "Order", id: input.id }),
  recover: async ({ resource }) => ({ id: String(resource.id) }),
})

export const renameOrderHandler = (runtime: UnboundRuntime) => createMutationHandler(bindRoute(runtime, renameOrder), renameOrder)
```

`changes: [orders]` says what the write changes. After the change is saved, the framework clears the cached answers of `orders` and then tells live clients ([live updates](live-updates.md)), if the runtime has `live: { bus }`. In that order, so a client that reads again gets the new answer.

If the process stops between saving and clearing, the client's retry with the same `Idempotency-Key` does the clearing and the telling, and does not make the change twice.

### Settings of `defineMutation`

`moduleKey`, `action`, the capability setting, `rateLimit`, `flag` and `quota` are those of `defineRead`. The others:

| Setting | Default | Allowed |
|---|---|---|
| `contract` | required | A `POST`, `PUT`, `PATCH` or `DELETE` contract with a JSON or empty output, for signed-in callers |
| `operation` | required | The work ([create an operation](create-an-operation.md)). Its idempotency mode must be the one of the contract |
| `toInput` | required | A function: the checked request becomes the input of the operation |
| `loadExisting` | none | A function that reads the record first. It gets read-only `persistence` in the caller's tenant |
| `resource` | required with idempotency | Names the record that is written |
| `recover` | required with idempotency | Reads the answer again for a retry. `null`: the record is gone |
| `changes` | none | A list of entities, or a function (see [Advanced](#say-exactly-what-changed)) |
| `maxBodyBytes` | 1 MiB | 1 to 67,108,864 (64 MiB) |

What the operation returns is the answer. Only what `output` declares is sent, and an answer that does not match is a 500.

## Flag and quota

The same two settings work on a read, a mutation and an entity:

```ts
export const limitedTitles = defineRead({
  contract: defineRouteContract({
    operationId: "limitedTitles",
    method: "GET",
    path: "/limited-titles",
    output: s.object({ titles: s.array(s.string()) }),
    rateLimited: true,
    errors: { 404: ["NOT_FOUND"] },
  }),
  flag: { key: "order-titles" },
  quota: { name: "reports", per: "principal" },
  rateLimit: { max: 10, timeWindow: "1 minute", consistency: "atomic" },
  moduleKey: "sales",
  action: "read",
  skipCapabilityCheck: true,
  returns: "plain",
  load: async () => ({ titles: [] }),
})
```

- **`flag`** serves the route only while a feature flag is on. Pass the flag service once, as `featureFlags` on the runtime.
- **`quota`** counts each request against a quota. Pass it once, as `quota: createQuota({ ... })` on the runtime ([quotas](quotas.md)).

On an entity you set them for every route, `flag: { key: "orders" }`, or for some, `flag: { create: { key: "new-orders" } }`.

| Setting | Default | Allowed |
|---|---|---|
| `flag.key` | required | The key of the flag. Only the value `true` is on |
| `flag.offStatus` | `404` | `404` or `403`. With 404 the contract must say `errors: { 404: ["NOT_FOUND"] }` |
| `flag.failureMode` | `"fail-closed"` | `"fail-closed"`, or `"fail-open"`: serve the route when the flag cannot be read |
| `quota.name` | required | A quota of `createQuota`. The contract must say `rateLimited: true` |
| `quota.amount` | `1` | A whole number from 1: the units of one request |
| `quota.per` | `"scope"` | `"scope"` counts the tenant together, `"principal"` counts each person |

A flag or a quota without its service stops the application at startup.

### What a request costs

| Request | Units |
|---|---|
| Refused before the quota: no session, no permission, flag off, rate limit | None |
| A mutation without its `Idempotency-Key` | None |
| Refused because the quota is used up | None. The same key may try again later |
| A read, also one answered from the cache | `amount` |
| A mutation that worked | `amount` |
| A retry with the same `Idempotency-Key` | None more |
| A mutation that failed after it was counted: a wrong body, a conflict, an error | `amount`. A retry with the same key costs none more |
| A mutation that takes no key (`"forbidden"`) | `amount` for each request |

## Serve them

One call serves the entity and your own routes:

```ts
import { createApplication, type ApplicationRuntime } from "@xonava/adapters/http"

export const shop = (runtime: ApplicationRuntime) => createApplication({
  runtime,
  entities: { orders: { definition: orders, path: "/orders" } },
  reads: { ordersByOwner, orderTitles },
  mutations: { renameOrder },
})
```

To serve one route yourself, use `bindRoute`, as above. It makes the **route binding** from the contract: the method, the path and the tenant or platform the route runs in. An entity has `bindEntity(runtime, orders, { path: "/orders" })` for its five routes.

## Advanced

### What the errors of a read mean

These are mistakes in `load`. The caller gets a plain 500 and your `reportError` gets the reason:

| Reason | Fix |
|---|---|
| A list is longer than `maxRows` | Ask the database for a page, or raise `maxRows` |
| A record misses a field of the entity | Return the whole row |
| A record is one the caller may not read | Add `readScope` to the filter |
| The answer does not match the contract | Return what `output` declares, or correct it. The error names the place, never the value |

To show data to people who may not read the entity, on purpose, use `returns: "plain"` and a small `output`. [Supporting reads](supporting-reads.md) is such a case.

A field that the rules hide may be missing or `[REDACTED]` in the answer even when `output` requires it, as on the entity's own routes. A typed client should expect that: declare fields that rules may hide as `.optional()`.

### The entity may be in another module

`moduleKey` and `action` decide who may call the route. The entity in `returns` keeps its own rules: the caller also needs `read` on **its** module, and the rows and fields are judged by that module's policies.

### When an answer is not cached

The answer is read live, and nothing is stored, when

- the caller's permission bundle has no `cacheScopeKey`, or no digest. This is the same rule as for the entity's own list;
- the caller asked for a consistency class;
- the answer is larger than `maxEntryBytes`, or `load` failed.

An audited read writes its record for cached answers too. A change of permissions gives another key, so the next request sees the new rules at once. A changed declaration (output, `returns` or `reads`) does not read what the old one stored.

### Share answers between callers

`load` gets `context`, which says who is asking, so each caller has their own cached answers. When `load` does **not** look at the caller, set `cache.shareAcrossCallers: true`: callers with the same permissions in the same tenant then share one answer. Do not set it when `load` uses `context.identity`: one person would get the answer of another.

### Read from a replica or the primary

With `consistency: { allow: ["strong", "eventual"] }` a caller may add `?consistency=strong`. It works as `readConsistency.list` on an entity, needs `resolveReadPersistence` in the runtime, and the contract must declare the optional query parameter `consistency` (and `maxLagMs` for `bounded-stale`). `load` gets `consistency`; pass it to `findMany`.

### Say exactly what changed

`changes` may be a function of the validated request:

```ts
import type { MutationChanges, MutationInput } from "@xonava/adapters/http"

/** The ids too, so a client that watches one other order is not told. */
export const changedOrders: MutationChanges<MutationInput<typeof renameOrder.contract>> = ({ input }) => [
  { entity: orders, ids: [input.params.id] },
]
```

It runs once per request, before the change is made, and again on a retry. So it must depend on the request only, and give the same answer each time. An error in it refuses the request before anything is changed. Without `ids`, clients that watch the entity's list are told, and clients that watch one record are not.

If you filed answers of your own in the cache, the function may also name their tags: `{ tags: ["report:1"] }`.

An operation with idempotency mode `"forbidden"` cannot declare `changes` for a cached entity: without a receipt, a crash after the change would leave old answers in the cache.

### What a flag does not cover

A flag closes the routes that name it. It does not close another way to the same records: an entity that includes this one, a custom read, a live topic or a bulk import. Give those their own flag. The flag is read after the session and the permission, so a caller without a session gets a 401 also while the flag is off.

A bulk route does not count the quota or the rate limit of its entity.

### A quota and its keys

The quota keeps the key of each counted mutation. Keep those records at least as long as the idempotency receipts, or an old retry is counted again. A key belongs to the caller and the operation: another person's request with the same key is counted.

With `idempotency: "derived"` the key is made from the input, so the body is read before the quota is counted, and a wrong body costs nothing.

### Two routes with one action

Two mutations may use the same `action`. They do not share a rate-limit counter, and an `Idempotency-Key` of one is refused with 409 by the other.

### Scope

An entity in `returns`, `cache.reads` or `changes` must live in the scope the route runs in, for example both in a tenant. Cached answers are filed per scope, so a write in another scope would never clear them. This is checked at startup.

### Limits

- A custom read is for signed-in callers. For a public read, publish the entity's own list or detail ([public reads](../spec/public-reads.md)).
- A read answers with JSON. Files and text need a handler of your own.
- `load` cannot write. A job or an event belongs in a custom write.
