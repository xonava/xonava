# HTTP framework adapters

The `@xonava/adapters/fastify`, `@xonava/adapters/hono`, `@xonava/adapters/express`, `@xonava/adapters/fetch`, and `@xonava/adapters/next` entry points bind the existing Fetch-based `CRUD()`, `createReadHandler()` and `createMutationHandler()` handlers to Fastify 5, Hono 4 or 5, Express 5, plain Fetch runtimes (Bun, Deno, Cloudflare Workers), and the Next.js App Router. Authorization, scope resolution, validation, optimistic concurrency, rate limiting, and idempotency stay in the existing HTTP handlers.

Install only the framework you use. Framework dependencies are optional peers and are not imported by `@xonava/adapters` or `@xonava/adapters/http`. Express TypeScript users also need `@types/express` 5. Node adapters require Node 22 or later; Hono's entry point uses Web APIs and has no Node transport imports.

## Fastify

```ts
import Fastify from 'fastify'
import { CRUD, resolveAdapterHttpMetadata } from '@xonava/adapters/http'
import { fastifyCrudPlugin } from '@xonava/adapters/fastify'

// definition is a compiled defineEntity() result; runtime is your existing CrudRuntime.
const handlers = CRUD(definition, {
  ...runtime,
  adapterDeps: { ...runtime.adapterDeps, resolveHttpMetadata: resolveAdapterHttpMetadata },
})
const app = Fastify()
await app.register(fastifyCrudPlugin, {
  prefix: '/people',
  handlers,
  origin: 'https://api.example.com',
  maxBodyBytes: 1024 * 1024,
})
await app.listen({ port: 3000 })
```

The plugin installs an encapsulated raw Buffer parser so malformed JSON, UTF-8, media types, and schema validation still reach the shared handlers. Other Fastify routes keep their existing parsers. Fastify's parser rejects oversized bodies before calling the adapter; the plugin's encapsulated error handler answers that refusal with the framework's 413 `REQUEST_BODY_TOO_LARGE`, the same status and code as Express and Hono. A route registered with `createFastifyHandler` instead keeps Fastify's own error handling for that refusal.

For individual handlers, use `createFastifyHandler(handler, options)`. Register a parser that reads nothing (as `fastifyCrudPlugin` does) in the same encapsulated plugin as those routes. A `parseAs: 'buffer'` parser also works, but Fastify then buffers the body before the handler can refuse the caller:

```ts
import { createFastifyHandler } from '@xonava/adapters/fastify'

await app.register(async scoped => {
  scoped.removeAllContentTypeParsers()
  scoped.addContentTypeParser('*', (_request, _payload, done) => done(null))
  scoped.post('/action', createFastifyHandler(writeHandler, {
    origin: 'https://api.example.com',
  }))
})
```

Do not attach a Fastify body schema or a hook that replaces raw bodies with parsed objects on these routes. The adapter rejects parsed bodies rather than reserializing them.

## Fetch (Bun, Deno, Cloudflare Workers)

```ts
import { createFetchCrudRouter } from '@xonava/adapters/fetch'

const route = createFetchCrudRouter({ '/people': handlers })
export default { fetch: route } // Bun.serve, Deno.serve(route) and Workers work the same way
```

Mount keys start with `/`, have no trailing slash, and none may be a path prefix of another (`/a` and `/a/b` are rejected). Routing uses the pathname only: `/people` and `/people/` reach the collection, `/people/<id>` the item with the percent-decoded id. A malformed encoding answers 400, other paths 404, and a known path with the wrong method 405 with an `Allow` header. HEAD runs the GET handler and returns its status and headers without a body. `createFetchHandler(handler)` wraps a single handler; neither entry point needs a framework.

## Next.js App Router

```ts
// app/people/route.ts
import { createNextCrudRoutes } from '@xonava/adapters/next'
export const routes = createNextCrudRoutes(handlers)
```

Re-export the methods Next expects: `export const { GET, POST } = routes.collection` in `app/people/route.ts` and `export const { GET, PATCH, DELETE } = routes.item` in `app/people/[id]/route.ts` (build `routes` in a shared module; Next rejects extra exports from a route file). Pass `idParam` when the segment is not named `[id]`; a missing or catch-all (array) segment answers 404. The binding uses structural types and does not import `next`.

## Hono

```ts
import { Hono } from 'hono'
import { createHonoCrudApp, createHonoHandler } from '@xonava/adapters/hono'

const app = new Hono()
app.route('/people', createHonoCrudApp(handlers))
app.post('/action', createHonoHandler(writeHandler))
export default app
```

Hono passes `context.req.raw` directly to the Fetch handler, preserving its body stream and abort signal. Mount handlers before middleware that consumes the raw body. Apply Hono's body-limit middleware if you need a transport-level limit; existing CRUD JSON parsing independently defaults to 1 MiB. Hono's parent router controls strict trailing-slash matching: the collection path in this example is `/people`.

For runtime connection metadata, pass `resolveHttpMetadata(context)` in the options. Use the deployment runtime's authenticated connection information. The callback can also access typed Hono bindings through `HonoAdapterOptions<YourEnv>`. No client IP is inferred from forwarded headers.

## Express

```ts
import express from 'express'
import { createExpressCrudRouter, createExpressHandler } from '@xonava/adapters/express'

const app = express()
app.use('/people', createExpressCrudRouter(handlers, {
  origin: 'https://api.example.com',
  maxBodyBytes: 1024 * 1024,
}))
app.post('/action', createExpressHandler(writeHandler, {
  origin: 'https://api.example.com',
}))
// Install JSON middleware afterward for unrelated routes.
app.use(express.json())
app.listen(3000)
```

Express adapters read and bound the raw request themselves. They can also accept a Buffer from `express.raw({ type: '*/*', inflate: false })`; configure that middleware's own size limit appropriately. Mounting after `express.json()` or `express.text()` fails closed with a configuration error. Compressed request bodies are not decompressed by the adapters. Requests retain `originalUrl`, including mount prefixes and repeated query parameters. Parent router parameters are merged into CRUD route parameters.

## Shared contract

CRUD helpers register these routes beneath the supplied mount point:

| Method | Path | Handler |
| --- | --- | --- |
| GET | `/` | `list(request)` |
| GET | `/:id` | `detail(request, params)` |
| POST | `/` | `create(request, context)` |
| PATCH | `/:id` | `update(request, context)` |
| DELETE | `/:id` | `delete(request, context)` |

The helpers accept the result of `CRUD(definition, runtime)`. Disabled entity routes retain their existing 405 response; unknown paths and methods use the host router's behavior. Individual adapters accept an `HttpHandler`: `(request, context?) => Response | Promise<Response>`, where `context.params` resolves to decoded route parameters. For a standalone detail route, wrap its distinct signature:

```ts
const detailHandler = async (request, context) =>
  handlers.detail(request, await context.params)
```

Node adapters require an explicit HTTP(S) `origin` without credentials, a path, a query, or a fragment. They never construct URLs from Host or forwarded headers. The default raw body limit is 1 MiB; `maxBodyBytes` counts bytes, not characters. A limit of zero allows only empty bodies. A request body is read from the connection only when the handler asks for it, up to the limit; a declared `Content-Length` above it is refused at once, and a chunked body above it fails where it is read (write handlers apply their route's limit to every such read). When a request is answered with a large (over 64 KiB) or chunked body still unread, the connection is closed; a small one is discarded and the connection reused. Responses stream with backpressure. Host parser limits may reject a request earlier than the adapter's limit.

Statuses, binary bodies, repeated Set-Cookie headers, idempotency headers, If-Match, request/correlation IDs, and Retry-After are preserved. Node response bridges strip hop-by-hop headers and suppress HEAD bodies. Socket disconnects abort the Fetch request signal and cancel streamed responses. A failure after response streaming begins terminates the stream; it cannot become a new JSON response.

Handler and conversion errors are answered by `createFrameworkErrorHandler()`. Every adapter (Hono, Fetch, Next.js, Express, Fastify) passes its `reportError` callback to the CRUD and write handlers it serves, so errors those handlers answer themselves (list, detail, create, update, delete, custom write handlers) reach it as well as errors thrown past them. A handler used without an adapter has no reporter. The reporter is bound to the request by the first adapter that receives it and cannot be replaced afterwards; the registry is internal and not part of the public API.

`reportError` receives the original error for:

- every unexpected error (anything that is not a framework error), answered as a generic 500;
- framework errors answered 5xx (persistence, configuration, timeout, unavailable and similar);
- 401 `UNAUTHORIZED` and 403 `FORBIDDEN`/`CAPABILITY_REQUIRED` refusals.

It does not receive expected outcomes: validation and body/media-type refusals (400, 413, 415), 404, 409, 428, 429 and a read replica that is behind (503 `READ_LAG_*`, a retry condition). A stored idempotent response that is replayed is not reported again. The callback may be synchronous or return a promise; a throw or rejection is dropped and never changes the HTTP response. The client only ever receives the sanitized envelope, never the reported error. Fastify parser errors and router-level errors stay under the framework's error handling.

`requestNormalization.resolveTrustedSession` returns `undefined` when the request has no login. On a route whose binding is authenticated and has no anonymous principal, every CRUD and write handler then answers 401 `UNAUTHORIZED` before scope resolution, admission, the repository, audit or the business action run; there is no need to throw from the resolver. Routes that allow an anonymous principal keep their existing behaviour, and an inconsistent binding stays a configuration error (500).

To integrate Node peer addresses, set `runtime.adapterDeps.resolveHttpMetadata` to `resolveAdapterHttpMetadata`. It supplies the socket peer address, never an automatic proxy-trust assertion. Continue configuring `resolveClientIp` using the existing trusted-proxy policy. If your application already supplies a metadata resolver, compose it explicitly instead of replacing its policy accidentally.

## Validation schemas

Entity `validation` schemas (`idParams`, `createBody`, `updateBody`, `listQuery`) and the `params`, `query`, and `body` schemas of a route contract accept either a schema with Zod-style `parse` and `parseAsync` methods or any [Standard Schema](https://standardschema.dev) v1, such as Valibot, ArkType, or Effect Schema. `parseJsonBodySafely` accepts the same.

- A schema with both `parse` and `parseAsync` is used as it is, so Zod schemas behave exactly as before.
- Any other Standard Schema is adapted by `toValidationSchema` from `@xonava/core/domain`. A failure throws `SchemaValidationError`, a `ValidationError` that carries the issues. Every adapter answers it like a Zod failure: 400 `VALIDATION_ERROR` with `details` holding each issue's `code` (`invalid`), dotted `path`, and `message`, truncated as for Zod.
- Path parameters and query strings validate synchronously. A Standard Schema that validates them asynchronously is a configuration error and answers 500; bodies may validate asynchronously.
- A Standard Schema with a version other than 1 is refused with a `ConfigurationError` when the entity or handler is defined.

## Idempotency policy

Whether a write takes an `Idempotency-Key` is the policy its operation declares, never a transport option. Every mutation definition declares `idempotency`:

| Policy | Header | Behaviour |
| --- | --- | --- |
| `{ mode: "required" }` | required | A write without `Idempotency-Key` answers 400 `REQUIRED_HEADER_MISSING`. |
| `{ mode: "derived", key: (input) => string }` | refused | The key is derived from the validated input and goes through the same scope, fingerprint and store path as a client key. A supplied header answers 400 `IDEMPOTENCY_KEY_NOT_ALLOWED`; a derived key that is empty, padded with whitespace or longer than 255 characters answers 400 `VALIDATION_ERROR` before any idempotency I/O. |
| `{ mode: "forbidden" }` | refused | No receipt is acquired and the idempotency port is never touched. A supplied header answers 400 `IDEMPOTENCY_KEY_NOT_ALLOWED`. |

The built-in create, update and delete operations declare `required`, so `CRUD()` always needs an `Idempotency-Key` and `createIdempotencyPort`. The old `scope.idempotency` option (`{ required }`, optional by default for custom write handlers) was removed in 0.6.0; setting it is a `ConfigurationError` that names `idempotency` on the operation. A `required` or `derived` mutation also needs `resource` and `recover`. A `derived` one must not configure `loadExisting` (a `ConfigurationError`): its key is derived before any record read so a retry replays even when the row is gone; use `required` there. Nested operations and jobs are not subject to the policy; it only governs how a transport obtains the key.

## Business actions

A write that is not a plain create, update or delete is a business action. Grant the action in the module catalog and the ABAC policies, and pass the name as `action` ([custom endpoints](../guides/custom-endpoints.md)):

```ts
const approveInvoice = defineMutation({
  contract: approveInvoiceContract, // from defineRouteContract
  moduleKey: "billing.invoices",
  action: "approve",
  customCapabilityKey: "billing.invoices.approve",
  operation: approveInvoiceOperation,
  toInput: ({ input }) => ({ id: input.params.id }),
  resource: ({ input }) => ({ entity: "invoice", id: input.id }),
  recover,
  changes: [invoiceDefinition],
})
const approve = createMutationHandler(bindRoute(runtime, approveInvoice), approveInvoice)

// Keep generic updates away from the fields only approve may change.
const handlers = CRUD(invoiceDefinition, { ...runtime, update: { protectedFields: ["status", "approvedAt"] } })
```

`CRUD()` also checks explicit cache key prefixes across the resources it is given. Pass the other compiled entity definitions of the application as `resources` in the runtime, the same list to every `CRUD()` call of the set; a duplicate prefix fails construction with a `ConfigurationError` naming both entities. Entities in a Drizzle registry are checked when they are registered, so include them in `resources` to compare them with `CRUD()` resources.

`approve` is admitted only by its own grant (an `update` grant does not imply it), a reserved name (`read`, `manage`, `create`, `update`, `delete`) fails at construction, and a generic update that touches a `protectedFields` entry is refused with 403. See [Business actions](../spec/operations.md#business-actions-normative).

## Committed responses in custom write handlers

A write handler that returns the row it changed must build that response from a fresh read, not from the value `execute` returned: the response has to honour the caller's read scope and field-read overrides, and an idempotent recovery after a crash has to produce the same bytes as the first response. `readCommittedRecord` is the function built-in create and update use for both. Call it from the operation's `after` hook and from `recover`:

```ts
import { readCommittedRecord } from "@xonava/adapters/http"

const read = (context: RequestContext, id: string, committedVersion?: number) =>
  readCommittedRecord({
    entity: invoiceDescriptor,        // versionField drives the revision check
    moduleKey: "billing.invoices",     // key the ABAC bundle is resolved for
    context,                           // operation.request in `after`, `context` in recovery
    persistence: createPersistence(context),
    adapterDeps,                       // only resolveAbacBundle is used
    entityScope: { kind: "tenant" },   // the structural scope the entity is registered with
    id,
    ...(committedVersion !== undefined ? { committedVersion } : {}),
  })

const approveInvoice = defineMutation({
  // ...
  operation: {
    // ...
    after: async ({ operation, result }) => {
      const committed = await read(operation.request!, result.id, result.version)
      return committed.kind === "record" ? { record: committed.record } : { success: true }
    },
  },
  resource: ({ input }) => ({ entity: "invoice", id: input.id, version: input.expectedVersion + 1 }),
  recover: async ({ resource, context }) => {
    const committed = await read(context, resource.id, resource.version)
    return committed.kind === "record" ? { record: committed.record } : null
  },
})
```

Arguments: `entity` is the descriptor (its `versionField` and declared fields); `moduleKey` selects the ABAC bundle; `context` is the trusted request context; `persistence` is the provider to read through (tenant scoping is added for tenant entities); `adapterDeps` supplies `resolveAbacBundle`; `entityScope` is the entity's structural scope declaration; `id` is the primary key; `committedVersion` is the version the write committed. The result is one of:

| `kind` | Meaning |
| --- | --- |
| `record` | The committed row, read under the read scope and projected with the caller's overrides. |
| `outside-read-scope` | The row exists in the structural scope but the caller may not read it. |
| `revision-unavailable` | The row is readable but its stored version is not `committedVersion`. The newer revision is never substituted. |
| `deleted` | No row with this id exists in the structural scope. |

These are internal outcomes, not HTTP responses. Do not let an unauthorized client tell `outside-read-scope` from `deleted`: answer both with the same response (built-in create and update return `{ "success": true, "reason": "CREATED_OUTSIDE_READ_SCOPE" }` or `UPDATED_OUTSIDE_READ_SCOPE` and no entity content). In `recover`, return `null` for every kind other than `record`; the framework then stores a stable 409 for the receipt. Separating `deleted` from `outside-read-scope` costs one extra read, issued only when the scoped read finds nothing and only with the structural scope (tenant, application and active-row filters), never an unscoped read.

## Hand-written endpoints

A read endpoint that is neither CRUD nor a write handler (a lookup list, a report) can reuse the request and admission steps of the built-in handlers instead of re-implementing them. Both helpers are exported from `@xonava/adapters/http`.

```ts
import { admitModuleAction, resolveEndpointRequestContext, resolveRequestMetadata } from "@xonava/adapters/http"

const requestMetadata = resolveRequestMetadata(request)
const context = await resolveEndpointRequestContext({
  request,
  routeKey: "warehouseOptions", // a key of requestNormalization.routeBindings
  normalization: requestNormalization,
  requestMetadata, // optional: omit to have the ids generated
})
const bundle = await adapterDeps.resolveAbacBundle({ moduleKey: "shop.orders", context })
admitModuleAction({ adapterDeps, moduleKey: "shop.orders", action: "assignWarehouse", context, bundle })
```

- For a JSON read, prefer `defineRead` and `createReadHandler`, which do all of this and apply field rules, the output contract and the cache ([custom endpoints](../guides/custom-endpoints.md)). The two helpers are for handlers the wrappers do not cover, such as a download.
- `resolveEndpointRequestContext({ request, routeKey, normalization, adapterDeps?, requestMetadata?, pathParameters? })` returns the trusted `RequestContext` (trusted session, scope resolution, admission evidence) exactly as CRUD and write handlers build it. A missing route binding is a `ConfigurationError`; a request without a login on a route that does not allow anonymous callers is refused with 401.
- `admitModuleAction({ adapterDeps, moduleKey, action, context, bundle, capabilityKey? })` applies the module and ABAC collection admission CRUD uses. A missing, unverified or other-module bundle, a deny, and a disabled module, action or capability are refused with 403. A conditional grant admits, because the per-record condition belongs to the action itself.
- `routeBindings` needs only the keys you use. The five CRUD keys (`list`, `detail`, `create`, `update`, `delete`) are required only by a CRUD handler whose route is enabled; `CRUD(...)` throws a `ConfigurationError` naming the missing key at construction. 

## Method and body matrix

Every write handler (CRUD `create`, `update` and `delete`, and a declared mutation) reads its body only after the caller has passed the checks that need none, in this order, and the first failure wins:

1. Overload protection, when configured (503).
2. Path and query parameters (400). Route parameters can decide the scope, so they are validated first.
   Then a declared `Content-Length` above the route's limit (413): it is read from the header, so no later step sees such a request.
3. Session resolution and scope admission (401, 403).
4. `assertValidCsrf`, for every non-public write route (403). It runs before the anonymous 401, so a forged request gets the same answer whoever sends it, and before any write, reservation or rate-limit count.
5. Anonymous caller (401), then the ABAC bundle and module action (403).
6. Feature flag (404 or 403), rate limit (429), then quota (429), each when declared. A required `Idempotency-Key` is checked before the quota is counted (400). With a derived key the quota is counted after the body.
7. The body: size, encoding, contract, content type, JSON and schema, as below.
8. Replay, input resolution, then the operation with its record and field rules.

So a 401, 403 or 429 now wins over a 400, 413 or 415 about the body (until 0.9 the body was read first). Refusals are read by `parseJsonBodySafely`'s rules (`packages/adapters/src/http/requestBody.ts`) are mapped by `createFrameworkErrorHandler` (`packages/adapters/src/http/handleFrameworkCoreError.ts`). List and detail handlers never read a body: they parse only the query and path parameters.

| Operation | Reads a body? | Empty body | Non-empty body, no body contract | Non-empty body, contract, not JSON | Malformed JSON | Over the byte limit |
| --- | --- | --- | --- | --- | --- | --- |
| list (`GET /`) | No | Answered normally | Ignored; answered normally | Ignored; answered normally | Ignored; answered normally | 413 `REQUEST_BODY_TOO_LARGE` at the Fastify and Express transports when `Content-Length` declares it, before the handler runs; a chunked body is not read. Hono: a Fetch GET cannot carry a body |
| detail (`GET /:id`) | No | Answered normally | Ignored; answered normally | Ignored; answered normally | Ignored; answered normally | Same as list |
| create (`POST /`) | Yes when `createBody` is declared; otherwise only checked | Declared: 400 `INVALID_JSON`. Not declared: passes the body check | 415 `BODY_NOT_ACCEPTED` | 415 `UNSUPPORTED_MEDIA_TYPE` when declared; `BODY_NOT_ACCEPTED` when not | Declared: 400 `INVALID_JSON`. Not declared: 415 `BODY_NOT_ACCEPTED` | 413 `REQUEST_BODY_TOO_LARGE` |
| update (`PATCH /:id`) | Yes when `updateBody` is declared; otherwise only checked | Declared: 400 `INVALID_JSON`. Not declared: passes the body check | 415 `BODY_NOT_ACCEPTED` | 415 `UNSUPPORTED_MEDIA_TYPE` when declared; `BODY_NOT_ACCEPTED` when not | Declared: 400 `INVALID_JSON`. Not declared: 415 `BODY_NOT_ACCEPTED` | 413 `REQUEST_BODY_TOO_LARGE` |
| delete (`DELETE /:id`) | No contract; only checked | Passes the body check | 415 `BODY_NOT_ACCEPTED` | 415 `BODY_NOT_ACCEPTED` | 415 `BODY_NOT_ACCEPTED` | 413 `REQUEST_BODY_TOO_LARGE` |
| declared mutation (`createMutationHandler`) | Yes when the contract has a body; otherwise only checked | Declared: 400 `INVALID_JSON`. Not declared: passes the body check | 415 `BODY_NOT_ACCEPTED` | 415 `UNSUPPORTED_MEDIA_TYPE` when declared; `BODY_NOT_ACCEPTED` when not | Declared: 400 `INVALID_JSON`. Not declared: 415 `BODY_NOT_ACCEPTED` | 413 `REQUEST_BODY_TOO_LARGE` |

Within step 7 the checks run in this order:

1. Size: a declared `Content-Length` above the limit, or more streamed bytes than the limit, gives 413 before the body is read.
2. Encoding: bytes that are not valid UTF-8 give 400 `INVALID_JSON`, even when no body contract is declared.
3. Contract: a non-empty body with no body contract gives 415 `BODY_NOT_ACCEPTED`, whatever its content type, and before the JSON is parsed.
4. Content type: with a contract, a non-empty body must be `application/json` or `application/*+json` with `charset=utf-8` if a charset is given. An empty body skips this check.
5. JSON: an empty or malformed body gives 400 `INVALID_JSON`.
6. Schema: a body that fails the declared contract gives 400 `VALIDATION_ERROR`.

An empty body is zero bytes. Whitespace alone is non-empty. Path and query parameters are validated before the body, so a parameter failure is answered first.

### Steps that read the body

A session, admission or delegation resolver that reads the body needs `readsRequestBody: true` on the request normalization, and an `assertValidCsrf` that reads a form or JSON token needs `csrfReadsRequestBody: true` on the adapter dependencies (it may return a promise, which is awaited). The write handler then reads the body, bounded by the route's limit, before that step, so these callers are not refused early. Read it through `request.clone()` when more than one step reads it. A step that consumes the body without the declaration is answered 500 with a `Fix:` reported to `reportError`, and nothing runs. A step that reads a clone without the declaration cannot be detected, so it reads before the other refusals, but never past the route's limit: when no length is declared, the request those steps receive fails with `REQUEST_BODY_TOO_LARGE` past it, clones included. It is the same request object; only `new Request(request)` reads around the limit, so do not use that in these steps. A rate-limit `key` is synchronous and cannot read the body. Only JSON bodies are accepted, so a body token is a JSON member and your schema must allow or strip it.

## Overload protection

Opt-in. `createOverloadProtection` refuses a request with 503 `SERVICE_UNAVAILABLE` and `Retry-After` while the process is saturated, before authentication and before the body is read. Pass it as `overload` to any adapter, or wrap a Fetch handler with `protect`. The rules are in [resilience](../spec/resilience.md#overload-protection).

```ts
import { createOverloadProtection } from "@xonava/adapters/http"

const overload = createOverloadProtection({
  maxInFlight: 100,
  essentialReserve: 10,
  isEssential: (request) => new URL(request.url).pathname.startsWith("/payments"),
  databaseWaiting: () => pool.waitingCount, // node-postgres
  maxDatabaseWaiting: 20,
  telemetry,
})

createExpressCrudRouter(handlers, { origin, overload })
overload.stats() // { inFlight, essentialInFlight, refused } for your metrics gauges
```

## OpenAPI

`generateOpenApiDocument` in `@xonava/adapters/openapi` describes the routes `CRUD()` serves as an OpenAPI 3.1 document (plain JSON, deterministic). It takes the compiled entity definition of each module, the route bindings the module's request normalization holds and the `scope` and `update` settings given to `CRUD()`, plus the document options. The specification is [OpenAPI description of CRUD routes](../spec/openapi.md).

```ts
import { generateOpenApiDocument } from "@xonava/adapters/openapi"

const document = generateOpenApiDocument(
  { resources: [{ definition: orders, routeBindings: normalization.routeBindings, scope: { scope: "tenant" } }] },
  {
    title: "Shop API",
    version: "1.0.0",
    // The session is resolved by your code, so say how a caller authenticates.
    securitySchemes: { session: { type: "apiKey", in: "cookie", name: "sid" } },
  },
)
await writeFile("openapi.json", `${JSON.stringify(document, null, 2)}\n`)
```

Custom operations and hand-written endpoints are documented by passing `operations` (routes declared with `defineRouteContract`, see [declare route contracts](../guides/declare-route-contracts.md)) next to `resources`. A route the entity disables is not documented, and a binding that does not match its handler (the wrong method, an operation key other than `<moduleKey>.<action>`, a record path that does not end in `/:id`) or a field type that has no JSON Schema is a `ConfigurationError`. Request bodies are built from the entity fields, not from your validation schemas: hold the document to your handlers with `assertOpenApiMatchesHandlers` from `@xonava/testing/openapi` (see [testing](testing.md#holding-an-openapi-document-to-the-handlers)).

### Serving the document and a docs page

Each adapter can serve the document and a self-contained docs page: `createHonoApiDocsApp`, `createExpressApiDocsRouter`, `fastifyApiDocsPlugin`, `createFetchApiDocsHandler` and `createNextApiDocsRoutes`, all over the shared `createApiDocsHandlers` in `@xonava/adapters/http`. The docs are off unless you call one. `access` is required: `{ authenticate }` (return exactly `true` to admit a request; anything else is 401) or `{ public: true }`. The page contains no script and loads nothing external, and both routes send `Cache-Control: no-store`, `X-Content-Type-Options: nosniff` and a Content-Security-Policy of `default-src 'none'`. See [serve your API docs](../guides/serve-api-docs.md) and [served documentation](../spec/openapi.md#served-documentation).

### Comparing two documents

`diffOpenApiDocuments(base, next)` in `@xonava/adapters/openapi` returns `{ changes, breaking, additive }`, each change `{ kind, code, location, message }`, ordered so the same two documents always give the same list. `formatOpenApiDiff` prints it. The rules are in [comparing documents](../spec/openapi.md#comparing-documents); CI runs it through `npm run verify:openapi` ([release checks](../guides/release-checks.md#openapi-contract-check)).

## Typed client

`createCrudClient` in `@xonava/adapters/client` is a typed Fetch client for the same routes. See [typed client](client.md).

## Verification

Run the transport and real-framework tests with:

```sh
npm run test -w @xonava/adapters -- src/http/__tests__/frameworkAdapters.test.ts src/http/__tests__/nodeTransport.test.ts
npm run typecheck
npm run lint
npm run build
npm test
```

Property suites in `packages/adapters/src/http/__tests__/fuzz/` send hostile bodies, headers, query strings, cursors, path identifiers and scope inputs to the CRUD and write handlers through Express, Fastify, Hono, the Fetch router and the Next.js routes on every `npm test`, and the release check reruns them at release volume (`http-fuzz` suite). They assert: no 5xx except for injected faults, no internal error text or stack frame in any response, every 4xx status and code in the documented set, no state change without a 2xx, no cross-tenant access, and the same status and code from every adapter. Tests cover real framework routing, compiled CRUD lifecycles, tenant isolation, authorization, OCC, idempotent replay, body validation/limits, cookies, binary streaming, host spoofing, cancellation, stream failures, and middleware/parser integration. CRUD lifecycle tests use an in-memory repository fixture; database adapter certification remains a separate suite.

Framework references: [Fastify content-type parsers](https://fastify.dev/docs/latest/Reference/ContentTypeParser/), [Fastify replies](https://fastify.dev/docs/latest/Reference/Reply/), [Hono requests](https://hono.dev/docs/api/request), and [Express API](https://expressjs.com/en/5x/api.html).
