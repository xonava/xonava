---
"@xonava/adapters": minor
---

A typed Fetch client for the CRUD routes.

- `createCrudClient(resources, { baseUrl, fetch?, headers?, idempotencyKey?, credentials? })` (`@xonava/adapters/client`) returns `list`, `get`, `create`, `update` and `delete` for each resource. It is derived from the compiled entity definitions and route bindings through the route resolution `generateOpenApiDocument` uses, typed from the entity and `CRUD()` types (including a custom `idParams` and `listQuery` schema), with no code generation, no runtime dependency and the global `fetch`.
- A call returns `{ ok: true, status, outcome, data, ... }` or `{ ok: false, status, error: { code, message, details }, ... }`; an HTTP error status is never thrown. `create` and `update` model `CREATED_OUTSIDE_READ_SCOPE` and `UPDATED_OUTSIDE_READ_SCOPE` as the `"outside-read-scope"` outcome. Record fields are optional (field-level read policy can omit them) and a masked value is a `string`. It throws `CrudClientTransportError` when a request does not complete and `CrudClientMisuseError` before sending when it is used wrongly.
- Writes whose operation policy is `required` (every CRUD write) get an `Idempotency-Key` from `crypto.randomUUID()` or the `idempotencyKey` option; the result and `CrudClientTransportError` carry the key, and `{ idempotencyKey }` retries with it. The header is never sent for `derived` or `forbidden` operations. `update` and `delete` require `{ version }`, by type and at runtime, and send it as a strong `If-Match`.
- The client and the OpenAPI document are held to each other by a test: one client operation per documented route, with the same path, method, required headers and status decoding. `docs/spec/openapi.md` states the rule; the guide is `docs/typescript/client.md`.
- `describeCrudClient` lists the operations; `resolveCrudRoutes` now also serves the client, and the generator reads the CRUD idempotency policy from one shared function.
