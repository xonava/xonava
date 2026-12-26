# Declare a route once: OpenAPI and a typed client for custom operations

`CRUD()` routes are documented and called through `generateOpenApiDocument` and `createCrudClient` without any extra declaration. A custom operation or a hand-written endpoint (for example the supporting read in [supporting-reads.md](supporting-reads.md), or the business action in [create-an-operation.md](create-an-operation.md)) has no entity to derive a contract from, so you declare it once with `defineRouteContract` from `@xonava/adapters/openapi`. For a read, [custom-endpoints.md](custom-endpoints.md) shows the wrapper that serves such a contract. That one declaration gives the OpenAPI operation, the types of `createOperationClient`, and what `assertOpenApiMatchesHandlers` holds your real handler to.

The declaration is HTTP-specific (method, path, headers), so it lives in `@xonava/adapters`; `@xonava/core` stays free of transport concerns.

## 1. Declare the route

```ts
import { contractSchema as s, defineRouteContract } from "@xonava/adapters/openapi"

const warehouse = s.object({ id: s.uuid(), label: s.string() })

export const warehouseOptions = defineRouteContract({
  operationId: "shop.orders.warehouseOptions",
  method: "GET",
  path: "/orders/warehouse-options",
  query: { q: s.string({ maxLength: 50 }).optional() },
  output: s.object({ items: s.array(warehouse), truncated: s.boolean() }),
})

export const assignWarehouse = defineRouteContract({
  operationId: "shop.orders.assignWarehouse",
  method: "POST",
  path: "/orders/{id}/assign-warehouse",
  params: { id: s.uuid() },
  body: s.object({ warehouseId: s.uuid() }),
  output: s.object({ id: s.uuid(), warehouseId: s.uuid(), version: s.integer({ minimum: 0 }) }),
  errors: { 400: ["WAREHOUSE_INACTIVE"], 404: ["NOT_FOUND"] },
  idempotency: "required",
  versioned: true,
  examples: [{ name: "assign", request: { params: { id: "00000000-0000-4000-8000-000000000001" }, body: { warehouseId: "00000000-0000-4000-8000-0000000000aa" } } }],
})
```

- `contractSchema` scalars are entity field descriptors: a `uuid`, `integer`, `decimal`, `datetime`, `enum` or nullable value is described in the document exactly as the same entity field is. Objects refuse properties they do not declare, on the way in and on the way out. Path parameters are scalars and query parameters are scalars or arrays of scalars; structured input travels in the body.
- `idempotency` is required for `POST`, `PUT`, `PATCH` and `DELETE` and refused for `GET`: it is the same policy an operation declares (`required`, `derived`, `forbidden`). Only `required` documents and sends `Idempotency-Key`.
- `versioned: true` documents and sends `If-Match` (428 without it, 409 for a stale version).
- `exposure: "public"` documents the route without a security requirement and without 401 and 403.
- `errors` adds the codes your handler answers with, by status, to the ones the contract implies (a session, a body, a key, a version, a rate limit, and 500, 503 and 504).

A contract is only what `defineRouteContract` returns: a spread copy, a JSON round trip or a cast is refused wherever a contract is read.

### Arrays, files, unions and headers

```ts
const card = s.object({ kind: s.enum(["card"]), last4: s.string() })
const bank = s.object({ kind: s.enum(["iban"]), iban: s.string() })

export const exportOrders = defineRouteContract({
  operationId: "shop.orders.export",
  method: "GET",
  path: "/orders/export",
  query: { status: s.array(s.enum(["open", "closed"]), { minItems: 1, maxItems: 2 }) }, // ?status=open&status=closed
  output: s.binary({ mediaTypes: ["text/csv"], maxBytes: 10 * 1024 * 1024 }),
  responseHeaders: { "x-row-count": s.integer({ minimum: 0 }) },
})

export const setPayment = defineRouteContract({
  operationId: "shop.orders.setPayment",
  method: "PUT",
  path: "/orders/{id}/payment",
  params: { id: s.uuid() },
  body: s.oneOf("kind", [card, bank]), // a discriminated union in TypeScript
  output: s.empty(),
  successStatus: 204,
  idempotency: "forbidden",
})
```

In a handler, read the request by the same contract, after the caller is admitted:

```ts
import { readRouteBody, readRouteQuery } from "@xonava/adapters/http"

const { status } = readRouteQuery(exportOrders, request) // ("open" | "closed")[]
const payment = await readRouteBody(setPayment, request) // the union, validated by "kind"
```

The client returns a `binary()` response body unread (`result.data` is a `ReadableStream`; `new Response(result.data).blob()` collects it), a `text()` body as a string, an `empty()` one as `undefined`, and the declared headers in `result.responseHeaders`. A `binary()` request body takes a `Blob`, an `ArrayBuffer`, a `Uint8Array` or a stream; pass `contentType` when the route declares several media types. The rules are in [the spec](../spec/openapi.md#arrays-bodies-unions-and-headers).

## 2. Document it with the CRUD routes

```ts
const document = generateOpenApiDocument(
  { resources, operations: [warehouseOptions, { contract: assignWarehouse, binding: routeBindings.assignWarehouse }] },
  { title: "Shop API", version: "1.0.0", securitySchemes: { session: { type: "apiKey", in: "cookie", name: "sid" } } },
)
```

Giving the compiled route binding makes the generator check that it serves the contract's method, path and exposure. Duplicate operation ids, two routes on one method and path template, an authenticated route without a security scheme, and an example that does not match its schema are `ConfigurationError`s. `examples` on a contract and on a CRUD resource (`{ definition, routeBindings, scope, examples: { record, create, update } }`) are emitted as named media-type examples.

## 3. Call it with a typed client

```ts
import { createOperationClient } from "@xonava/adapters/client"

const client = createOperationClient({ warehouseOptions, assignWarehouse }, { baseUrl: "https://api.example.com" })
const result = await client.assignWarehouse({ params: { id }, body: { warehouseId } }, { version: 3 })
if (!result.ok && result.error.code === "WAREHOUSE_INACTIVE") { /* narrowed to the declared codes */ }
```

It shares the transport of `createCrudClient`. Input and output types come from the declaration; a call that does not match the schemas throws `CrudClientMisuseError` before sending; an error whose status or code the document does not list is `UNEXPECTED_RESPONSE` with what arrived in `details`.

## 4. Hold the handler to the contract

```ts
await assertOpenApiMatchesHandlers({ resources: [] }, document, {
  fetch, authenticatedHeaders,
  fixtures: {},
  operations: {
    "shop.orders.assignWarehouse": {
      request: async () => ({ path: { id }, body: { warehouseId }, headers: { "If-Match": `"${await currentVersion()}"` } }),
      errors: [{ name: "for an inactive warehouse", request: inactiveWarehouseRequest, status: 400, code: "WAREHOUSE_INACTIVE" }],
    },
  },
})
```

A handler that returns a field the output does not declare, answers an undeclared status or error code, does not enforce a documented required header or query parameter, ignores the session requirement, or needs a header the document omits fails with a list of every problem. Declared statuses no scenario provoked are in the report's `unexercised`. The tested example is `packages/testing/integration/shared/operationsOpenApi.ts`.
