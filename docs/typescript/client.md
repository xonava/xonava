# Typed client

`createCrudClient` in `@xonava/adapters/client` is a typed Fetch client for the routes `CRUD()` serves. It is derived from the compiled entity definitions and route bindings, the same inputs `generateOpenApiDocument` reads, so there is no code generation step and it never parses the OpenAPI document. It has no runtime dependencies and uses the global `fetch`. The rule that the client and the document agree is in [OpenAPI description of CRUD routes](../spec/openapi.md#the-typed-client).

```ts
import { createCrudClient } from "@xonava/adapters/client"

const client = createCrudClient(
  { orders: { definition: orders, routeBindings: normalization.routeBindings } },
  { baseUrl: "https://api.example.com", headers: () => ({ authorization: `Bearer ${token()}` }) },
)

const created = await client.orders.create({ name: "Desk", quantity: 2 })
if (created.ok && created.outcome === "record") {
  const { id, version } = created.data
  const updated = await client.orders.update(id!, { quantity: 3 }, { version: version as number })
  if (!updated.ok && updated.status === 409) { /* stale version: reload and retry */ }
}
```

Each resource has `list(query?)`, `get(id)`, `create(body)`, `update(id, patch, { version })` and `delete(id, { version })`. Options: `baseUrl`, `fetch`, `headers` (an object, or a function called per request), `idempotencyKey` (a key generator) and `credentials`. Every call also takes `{ signal }`.

## Results

A call returns `{ ok: true, status, outcome, data, headers, requestId, readSource }` or `{ ok: false, status, error: { code, message, details }, retryAfterSeconds, headers, requestId, readSource }`. An HTTP error status, a 409 for a stale version or a 400 for a bad body, is a result with `ok: false`, never an exception. `outcome` is `"page"` (list), `"record"` (get, create, update), `"deleted"`, or `"outside-read-scope"` for a create or update the caller may not read back: the write was applied and `data` is `{ success, reason }`, as in the OpenAPI document. A response that is not the error envelope (a proxy's HTML, say) is `{ ok: false, error: { code: "UNEXPECTED_RESPONSE" } }`.

The client throws only for what is not an answer. `CrudClientTransportError` means the request did not complete (the network failed, the call was aborted) or a success body was unreadable; its `cause` is the original error. `CrudClientMisuseError` means the client was used wrongly and nothing was sent: a missing, negative or non-integer `version`, a missing id, a malformed idempotency key, a route the entity disables, or no `baseUrl`. The promise rejects; the request is never sent.

## Types

Types come from the entity and `CRUD()` types: `create` takes the create body type, `update` the update body type, and `get` and `list` return rows of the detail and list row types. A custom `idParams` schema types the `id` argument by its `id`, and a custom `listQuery` schema types the `list` query (it is then required when the schema has a required field); without them the id is a string and the query is the default one (`page`, `pageSize`, `sorting`, `filters`, `fields`, `cursor`, `before`, `limit`). `total: "none"` skips the count of an offset page (the page then carries `pageInfo.hasNextPage` and no `rowCount`); a bounded total carries `rowCountCapped`. Query values are sent as text, objects and arrays as JSON, and `fields` comma-separated.

`list` and `get` take a typed `consistency` read option: `"strong"`, `"session"`, `"eventual"` or `{ class: "bounded-stale", maxLagMs }`. It is sent as `consistency` and `maxLagMs`, and checked against the route's own policy before anything is sent (a class the route does not allow, a bound below its floor, a malformed bound: `CrudClientMisuseError`). There is no `fallbackToPrimary` and no `transaction` to ask for: the route decides the first and HTTP cannot carry the second. `readSource` on a result is `{ source: "primary" | "replica", lagMs, fellBackToPrimary }` from the `x-xonava-read-*` response headers, or `undefined` when the request asked for no class or the server sent none. A lag refusal is `{ ok: false, status: 503, error: { code: "READ_LAG_EXCEEDED" | "READ_LAG_UNKNOWN" }, retryAfterSeconds }`.

Record fields are optional in the result type. Field-level read policy can omit any field, and `fields` narrows a list, so a type that promised a field would be wrong for some caller. A masked field arrives as a masked string (`j***@example.com`, `***1234`) whatever its declared type, so each field is typed as its declared type or `string`.

## Versions

`update` and `delete` need `{ version }`, the `version` value of the record you read. An entity that enables those routes must declare a version field, so the option is required by the type and checked at runtime. The client sends it as a strong entity tag, `If-Match: "3"`.

## Idempotency

The idempotency policy belongs to the operation. Every CRUD write is `required`, so the client adds an `Idempotency-Key` to `create`, `update` and `delete`: the `idempotencyKey` option of `createCrudClient` if given, else `crypto.randomUUID()`. A header that is not required for an operation (a `derived` or `forbidden` policy) is never sent, even if it is in your default `headers`.

The result of a write, success or failure, carries `idempotencyKey`, and so does a `CrudClientTransportError`. To retry a write whose outcome you do not know, pass the same key; the server replays the first result instead of writing again:

```ts
const first = await client.orders.create(body).catch((error) => error)
const key = first.idempotencyKey            // a result or a CrudClientTransportError
const again = await client.orders.create(body, { idempotencyKey: key })
```

A key reused with a different body is refused with 409 `CONFLICT`.

## Includes and relation types

`get` and `list` take `include`, the relation paths the entity allowlists for that route. A path outside the allowlist is a compile-time error, and the client refuses it again before sending. The result carries the relations asked for, typed from the definition:

```ts
const result = await client.posts.get(id, { include: ["author", "comments", "comments.author"] })
if (result.ok) {
  result.data.author            // CrudRecord<Author> | null   (to-one)
  result.data.comments          // readonly CrudRecord<Comment>[]   (to-many)
  result.data.comments[0]?.author
}
// client.posts.get(id, { include: ["tags"] })   // error: "tags" is not allowlisted for detail
```

Each requested relation is present (`null` or `[]` when nothing is readable); fields of the related records are optional like the root's. Relation names, cardinality, targets and the allowlist are carried in the definition's type; see [typed relations](../spec/relations.md#typed-relations). TypeScript infers them only when `defineEntity` is called without explicit type arguments; with explicit row types (`defineEntity<Row, Create, Update>`), pass `Relations` and `Includes` as the eighth and ninth type arguments, or name the relations at the call site as an override:

```ts
const result = await client.orders.get<{ twin: CrudRelationOne<Order> }>(id, { include: ["twin"] })
```

The override is a second overload: `include` is then a plain string list, checked at runtime.

## What the client needs at runtime

The client reads compiled definitions and route bindings, the same objects the server mounts. Import them from a module the browser can load, or build the client on the server or in a worker. `describeCrudClient(resources)` lists the operations the client exposes (path, method, idempotency policy, version header, outcomes), which is what the agreement test compares with the document.

## Custom operations and hand-written endpoints

`createOperationClient` in `@xonava/adapters/client` is the same client for routes declared with `defineRouteContract` (see [declare route contracts](../guides/declare-route-contracts.md)). It shares the transport, the `Idempotency-Key` and `If-Match` behaviour and the error handling above; each method takes `{ params, query, body }` as the contract declares them and `{ signal, idempotencyKey?, version? }`, and its input, output and error codes are inferred from the contract.
