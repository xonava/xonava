# OpenAPI description of CRUD routes

## Scope

An application that serves entities through the built-in CRUD routes MUST be able to describe them as an OpenAPI 3.1 document that generation derives from the same compiled definitions the handlers run, and that a test holds to the handlers' behaviour. This page defines what that document states for the five CRUD routes (list, detail, create, update, delete). Cursor pagination is outside it. Hand-written endpoints and custom operations are described by a route contract ([Declared routes](#declared-routes)). The typed client is not generated from the document, but it MUST agree with it ([The typed client](#the-typed-client)).

The generator is a pure function of the compiled entity definitions, their compiled route bindings and the runtime settings given to the CRUD handlers, plus the document options (title, version, servers, how a caller authenticates). It reads no request, no clock and no environment. It does not run a handler.

## The document

- The document MUST be plain JSON with `openapi` set to a 3.1 version, an `info` object with a title and a version, a `paths` object and `components`.
- The same input MUST give byte-identical JSON. Object keys are in code-unit order (the root puts `openapi` and `info` first), paths are sorted, parameters are sorted path, then query, then header, then by name, and every list the generator builds from a set (required fields, error codes) is sorted. The order in which fields, resources or allowlists are declared MUST NOT change the output. Enumeration values keep their declared order.
- Each documented route is one operation. Its identifier is `<moduleKey>.<action>`, its tag is the entity name and its `x-xonava-route` is the key of the compiled route binding.
- A route the entity disables, a route without a compiled binding, an operation with `internal` exposure and anything that is not one of the five CRUD routes MUST NOT appear. A binding for a disabled route, a missing binding for an enabled route, a public route binding for anything but a list or detail that declares a public read, a method other than the handler's (`GET`, `GET`, `POST`, `PATCH`, `DELETE`), an operation key other than `<moduleKey>.<action>`, a record path that does not end in `/:id`, a path with any other parameter, and collection and record paths that do not share one collection path are `ConfigurationError`s: the handlers would not serve them as described.
- `HEAD` is not documented. A transport binding MAY answer `HEAD` for a `GET` route; that is not part of the handler's contract.

## Parameters

- The record routes have the path parameter `id`: a UUID unless the entity declares its own `idParams` schema, in which case it is a non-empty string.
- List accepts `page` (integer, 1 to 1,000,000, default 1; a page starting deeper than the route's `maxOffset` is refused), `total` (`exact`, `bounded` or `none`, offset routes only: it can only lower the count the route is configured for), `pageSize` (integer, 1 to 100, default 10), `sorting` (a JSON array of `{ id, desc? }` with at most three keys, naming only the entity's sortable fields), `filters` (a JSON object with `logic`, `conditions` and, when the entity has searchable fields and a substring or prefix search strategy, `search`, naming only its filterable fields), `fields` (comma-separated field names) and `consistency`. The JSON parameters are strings of at most 65,536 bytes. `cursor`, `before` and `limit` are not documented: the CRUD routes paginate by offset and refuse them with 400. A parameter that the entity's own `listQuery` schema adds or removes is not reflected; the document states what the handler reads.
- `Idempotency-Key` (a string of 1 to 255 characters) is documented on every write and is required: the idempotency policy belongs to the operation, and every built-in CRUD write declares `idempotency: { mode: "required" }`.
- `If-Match` is documented on update and delete when the entity has a version field, and is required: a request without it is refused with 428. Its value is a strong entity tag holding the record's version, quoted or bare; any other value is refused with 409.
- List and detail accept `consistency`: its enum is exactly the classes the route allows (`readConsistency` of the entity, default `eventual`, `session`, `strong`), sorted, and never `transaction`. A route that allows `bounded-stale` also documents `maxLagMs` (integer, from the route's `minLagMs` to seven days). A route that allows no class documents neither. `fallbackToPrimary` is the route's decision and has no parameter. A list or detail success documents the optional response headers `x-xonava-read-source`, `x-xonava-read-lag-ms` and `x-xonava-read-fallback` ([read consistency](query.md#read-consistency-classes)).
- A parameter that is required carries `x-xonava-missing-response` with the status and error code the handler answers when it is absent.

## Request bodies

Create and update bodies are JSON objects built from the entity's fields, not from the entity's validation schemas, which are opaque. The writable fields are the declared fields except the primary key, the tenant field, the version fields, the immutable fields, the entity scope field, the soft-delete fields and, for update, the fields the runtime reserves (`update.protectedFields`). Create requires each writable field that is not nullable; update requires none. Bodies refuse additional properties. A body that the entity's validation schema accepts but that does not satisfy this schema, or the reverse, is a difference in what the application's schemas allow, not in the framework.

## Field types

| Field type | JSON Schema |
|---|---|
| `string` | `string` |
| `uuid` | `string`, format `uuid` |
| `number` | `number` |
| `integer` | `integer`, with the `minimum` and `maximum` of an integer scalar |
| `boolean` | `boolean` |
| `decimal` | `string` holding a decimal number, as the SQL drivers return it |
| `datetime` | `string`, format `date-time` |
| `date` | `string` |
| `enum` | `string` with the declared values |
| `json` | any JSON value |

A nullable field also accepts `null`. A `custom` field with a durable codec is described by the codec's `encodedSchema` (its wire form, see [serialization](serialization-and-formats.md#durable-codecs-in-persistence)); a codec without `encodedSchema` MUST be a `ConfigurationError`. A field type that has no entry here, a custom scalar and an enum without values MUST be a `ConfigurationError` that names the entity and the field. The generator MUST NOT approximate a type.

## Responses

A record schema lists every declared field and requires none: a field the caller may not read is omitted or masked, and `fields` narrows a list. A masked value is a string whatever the field's type, so a document cannot promise more. A record has no other property.

| Route | Success | Body |
|---|---|---|
| list | 200 | `rows`, `page`, `pageSize` and, for an offset page, `rowCount` with `rowCountCapped` for a bounded total, or `pageInfo` (`kind: "offset"`, `hasNextPage`, `hasPreviousPage`) and no `rowCount` when the page ran no count |
| detail | 200 | the record |
| create | 201 | the record, or `{ success, reason: "CREATED_OUTSIDE_READ_SCOPE" }` when the caller may not read it back |
| update | 200 | the record, or `{ success, reason: "UPDATED_OUTSIDE_READ_SCOPE" }` |
| delete | 200 | `{ message: "Deleted" }` |

Every response carries `x-request-id` and `x-correlation-id`. Every error body is the envelope `{ error, code, details? }`. The document MUST list only the error statuses the handler can answer with, each with the public codes it carries:

| Status | Codes | Routes |
|---|---|---|
| 400 | `VALIDATION_ERROR`; for writes also `BAD_REQUEST`, `INVALID_JSON` and, when `Idempotency-Key` is required, `REQUIRED_HEADER_MISSING` | all |
| 401 | `UNAUTHORIZED` | all |
| 403 | `FORBIDDEN`, `CAPABILITY_REQUIRED` | all |
| 404 | `NOT_FOUND` | detail, update, delete |
| 409 | `CONFLICT`; for update and delete also `OPTIMISTIC_CONCURRENCY_FAILED` | writes |
| 413 | `REQUEST_BODY_TOO_LARGE` | writes |
| 415 | `UNSUPPORTED_MEDIA_TYPE`; `BODY_NOT_ACCEPTED` for delete | writes |
| 428 | `PRECONDITION_REQUIRED` | update and delete with a version field |
| 429 | `RATE_LIMIT_EXCEEDED`, with an optional `Retry-After` | routes the entity rate limits |
| 500 | `INTERNAL_SERVER_ERROR` | all |
| 503 | `SERVICE_UNAVAILABLE`, `CANCELLED`, with `Retry-After`; on a list or detail route that allows `bounded-stale` also `READ_LAG_EXCEEDED` and `READ_LAG_UNKNOWN` | all |
| 504 | `TIMEOUT` | all |

Errors raised by an application's hooks are reported with the codes of the framework error they throw; a hook that throws an error with another status is outside the document.

## Security

Every documented route is authenticated and MUST carry a security requirement. Because a session is resolved by application code, the document cannot know how a caller authenticates: the options MUST declare at least one security scheme whenever a route is documented, and a requirement MUST name only declared schemes. Without options, the requirement is any one of the declared schemes. A write whose scope requires CSRF validation says so in its description; the header or token is the application's. A binding to a public route is a `ConfigurationError` for create, update and delete, and for a list or detail whose entity declares no `publicRead` for that action ([public reads](public-reads.md)). A public list or detail is documented with `security: []`, no 401 response, and response schemas that contain only the projected fields; included entities are restricted to their own public projection.

## Declared routes

A custom operation or hand-written endpoint is declared once as a route contract and documented next to the CRUD routes.

- A contract states: an operation id, a method (`GET`, `POST`, `PUT`, `PATCH`, `DELETE`), a path template whose `{name}` segments are exactly its path parameters, scalar path parameters, query parameters that are scalars or arrays of scalars, an optional body (not for `GET` or `DELETE`), a success body and status (200, 201, 202 or 204), its success response headers, the error codes it adds by status, an idempotency policy, whether `If-Match` is required, whether it is `authenticated` or `public`, whether it is rate limited, and named examples. A write MUST declare an idempotency policy and a read MUST NOT.
- Scalars use the field types table above; objects refuse undeclared properties and require each property not marked optional.
- A contract that is not one made by the declaring function (a copy, a deserialized object, a cast) MUST be refused.
- Its operation carries the operation id, `x-xonava-route` when a route key is known, the declared parameters (a required query parameter carries `x-xonava-missing-response` with 400 `VALIDATION_ERROR`), `Idempotency-Key` only for the policy `required`, `If-Match` for a versioned route, and a security requirement unless it is public (then an empty one).
- Its error responses are the statuses its declaration implies (400 for input, 401 and 403 when authenticated, 409 and 428 when versioned, 413 and 415 with a body, 429 when rate limited, 500, 503, 504) plus the declared codes. A status with the codes of a CRUD response shares its name; any other combination is named after its status and codes.
- Operation ids are unique across CRUD and declared routes, and two routes MUST NOT answer one method on path templates that differ only in parameter names. Given the compiled route binding, a different transport, method, path or exposure is a `ConfigurationError`.
- Examples (of a contract, and `record`, `create` and `update` examples of a CRUD resource) are emitted as media-type examples and MUST satisfy the schema they illustrate, or generation fails; an example for a route the entity disables fails too.

### Arrays, bodies, unions and headers

- **Array query parameters.** The items are scalars; `maxItems` is required, and a required array declares `minItems` of at least 1. The document states `style: form` and `explode: true`: the name is repeated, once per value, and no other form is read. A single value is an array of one. An empty array is no parameter. A repeated name that is not an array parameter MUST be refused with 400.
- **Empty responses.** An `empty()` output (status 200, 202 or 204; 204 has no other) has no `content` in the document. The client's `data` is `undefined`; a body there is a failure. The behaviour check fails a response with a body or a `Content-Type`.
- **Bodies that are not JSON.** `binary()` and `text()` declare media types (lowercase, no parameters; a request MAY declare only `*/*`, meaning any) and `maxBytes`. The media object carries `x-xonava-content` and `x-xonava-max-bytes`; `text` also the schema `{ "type": "string" }`. JSON media types are refused. A handler MUST compare the declared `Content-Type` only and never guess a type from the bytes (415), and MUST refuse a body over `maxBytes` while reading it (413; a route that declares `tooLarge: 400` answers 400 `VALIDATION_ERROR` and says so in `x-xonava-too-large-response`). Text is UTF-8. `lengthRequired` (`x-xonava-length-required`) refuses a request without `Content-Length` with 400.
- **`oneOf`.** Only with a discriminator: every branch is an object with the required property, declared as a string enum, and no value is in two branches. The document states `discriminator.propertyName`; the value of that property picks the one branch that is validated. An undiscriminated or nullable `oneOf` is refused.
- **Response headers.** A name, a scalar schema and whether it is always sent (not `.optional()`). The headers the framework or the transport owns (`x-request-id`, `x-correlation-id`, `etag`, `retry-after`, `content-type`, `content-length`, `cache-control`, `x-xonava-*`, `access-control-*` and the like) MUST NOT be redeclared, and `set-cookie` is refused. The client returns them typed as `responseHeaders` and fails a success without a required one; across origins the server must expose them with `Access-Control-Expose-Headers`. The behaviour check holds them to their schema.
- Examples of a body that is not JSON are refused.

A hand-written handler SHOULD read its request with `readRouteQuery` and `readRouteBody` (`@xonava/adapters/http`), which apply these rules from the contract itself. A read route SHOULD use the [declared read](custom-endpoints.md#declared-read), which also applies the permission, field and cache rules.

The behaviour check drives each declared route with a supplied valid request and supplied requests for its declared errors, and applies the same checks as for CRUD: documented status, body (so a property outside the declared output fails), content type and headers, required headers and query parameters, optional ones omitted, a caller without a session, and a header the request needs that the document does not list. The typed client for contracts MUST agree with the document in the same way as the CRUD client: path, method, required headers, query, body, success status, and error codes (a status or code the document does not list is not decoded as a known failure).

## Conformance

`assertOpenApiMatchesHandlers` (`@xonava/testing/openapi`) drives the real handlers through their HTTP router and MUST pass for a conforming implementation. It checks that:

1. the document is structurally valid and every `$ref` resolves, and every schema uses only keywords the harness can validate;
2. the routes the compiled bindings serve are exactly the documented operations, and a method the document does not describe on a documented path is not served;
3. every response is documented for its operation: its status, its body validated against the schema of that status, its content type and its required headers;
4. omitting a required header or query parameter gives the status and code the document names, and omitting one documented as optional still succeeds;
5. a route answers 401 to a caller without a session.

A difference is a mismatch report that lists every problem, not the first. Passing the check against one real persistence adapter for each CRUD route is the evidence that a document describes that adapter's handlers.

## Served documentation

An adapter MAY serve the document and a docs page. It MUST be off unless the application enables it, and enabling it MUST require an explicit choice between authenticated and public access; there is no default. An authenticated route MUST answer a request the application's check does not admit with 401 and the framework's error body, and MUST NOT send any of the document. Only `GET` and `HEAD` are answered; another method gets 405 before any check.

The page MUST be rendered from the document alone, MUST escape every value taken from it, and MUST NOT contain a script or load a resource from another origin. Every response MUST carry `Cache-Control: no-store`, `X-Content-Type-Options: nosniff` and a Content-Security-Policy that forbids scripts and frames. The bytes served are the document as given when the handlers were created.

## Comparing documents

A comparison of a base document with a next document classifies every observable difference as `breaking` (a client or server written against the base can fail against the next) or `additive` (it cannot), and MUST give the same list, in the same order, for the same two documents. Direction decides the class: a request is read by the server, a response is written by it.

- Breaking in both directions: a removed path, operation, response, response header, parameter or property; a removed media type (a request that now takes `*/*` still takes it); a changed body kind (JSON, text, binary); a changed parameter `style` or `explode`; a changed discriminator; a changed `format` or `pattern`; a removed or changed server; security added to an operation or an accepted security alternative removed; an `allOf` that changed; a changed schema keyword the comparison does not understand.
- Breaking in a request only: a field, parameter or body made required or added as required; a narrowed type; a removed enum value; a tightened bound; a closed object (`additionalProperties`); a removed `oneOf`/`anyOf` alternative; an array parameter that became scalar, or a scalar that became an array needing more than one value; a lowered size limit; a newly required `Content-Length`.
- Breaking in a response only: a widened type; an added enum value; a loosened bound; a property that may now be absent; an opened object; an added `oneOf`/`anyOf` alternative; an added media type, also where there was no body; a raised size limit.
- With a discriminator, `oneOf` branches are matched by the values that name them and compared one with the other.
- Additive: the reverse of each rule above, and an added path, operation, response, optional parameter or optional property.

Descriptions, titles, examples, defaults, `info`, vendor extensions and components no operation reaches are not compared.

## The typed client

The typed Fetch client (`createCrudClient`, `@xonava/adapters/client`) is derived from the same compiled definitions and route bindings as the document, through the same route resolution, and never reads the document. The client and the document MUST agree. For every route the document lists:

1. the client exposes exactly one operation, with the same `operationId`, path and method, and exposes none for a route the document does not list;
2. the client sends exactly the headers the document marks required: `Idempotency-Key` where the operation's idempotency policy is `required`, `If-Match` where the document requires it, and no other optional header;
3. the client sends only the query parameters the document lists, and a body exactly where the document has a `requestBody`;
4. the client's success status is the document's, it decodes a success body to the outcome the document describes (a record, a page, `Deleted`, or for create and update a record or the outside-read-scope body), and it decodes every error status the document lists, with each of its codes, to a failure result that carries the status and code.

The client's idempotency header follows the operation's policy: sent for `required`, never sent for `derived` or `forbidden`. A change to the generator or the client that breaks one of these points is a failing test, not a documentation difference: `packages/adapters/src/client/__tests__/openapiAgreement.test.ts` holds both to each other.
