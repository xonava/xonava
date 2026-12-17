# Public reads

A list or detail CRUD route MAY be served without a session. This is opt-in per entity and per route, and every rule below fails closed. Declaring `publicRead` makes nothing public; a route is public only when it is bound to a route compiled `public`.

## Declaration

An entity declares `publicRead: { catalog, list?, detail? }`.

- `catalog` is the entity module's ABAC catalog; it MUST list `read`.
- Each of `list` and `detail` has `policies` (allow and deny ABAC policies) and `fields`, an explicit allowlist. There is no default "all fields". `list` also has `limits` (`maxPageSize` at most 100, `maxOffset`, `maxPredicateNodes`, `maxSortFields`), all required.
- The route MUST be enabled and the entity MUST NOT be system scoped. The entity policy MUST skip the capability check (a public route has no capability key).
- Policies MUST target exactly the default scope type of the entity (tenant or platform), the action `read` only, no capabilities, no `userAttr` condition, no validity window, and at least one allow.
- `fields` MUST be a non-empty unique subset of the entity fields, MUST NOT contain a scope, application, version or soft-delete field, nor a field classified confidential or restricted.
- The route MUST have a rate limit that is not `fail-open`. The default sort column MUST be projected. `fullText` search and the list or detail projection hooks are refused.

Violations are `ConfigurationError`s when the entity is defined, or when `CRUD()` builds handlers or `generateOpenApiDocument` runs.

## Evaluation

The request flows through the same pipeline as an authenticated one, with an anonymous principal: the authorization compiler, plan enforcement, tenant scope, soft-delete filter, query budgets and projection. The session is never read on a public route, so a session cannot widen a result. The projection is applied last; filters, sorts, search and `fields` naming a field outside the projection are refused with the same generic validation error as an unknown field, and counts and cursors only involve projected fields.

## Tenant scope

A public route resolves its scope only from its compiled resolver (host, path or header), never from query, body, cursor or session. The resolver's allowed target kinds MUST be exactly the entity's scope kind. A tenant-scoped entity outside a resolved tenant scope is refused with 403. Module entitlements of the resolved tenant still apply.

## Includes

An include on a public route MUST target an entity that declares a public read for the needed route (to-many: list, to-one: detail), and the relation key MUST be in the owner's projection. Otherwise the definition is refused.

## Rate limit, cache, consistency

The rate-limit key is the client identity from `resolveClientIp`, namespaced `public:`. A missing `resolveClientIp`, a missing rate limit or an unidentifiable client is refused. A public read's cache partition is derived from the public policy digest and projection, and is never equal to an authenticated partition. A public route accepts no read-consistency class unless the entity declares `readConsistency` for it.

## OpenAPI and client

Public operations carry `security: []`, separate `...Public...` response schemas with only projected fields, and no 401. The typed client sends no default headers and omits credentials for them.

## Cursors

A public list pages by cursor when its entity declares `pagination: { strategy: "cursor", uniqueFields, nullableFields?, maxCursorBytes?, cursorTtlMs? }` and `CRUD()` is given `cursorIntegrity`. It is the same code path as an authenticated list: the declaration applies to both exposures of the entity, and the public route adds nothing to it but restrictions.

- **Declaration.** `listDefaults.sortColumn` MUST be one of `uniqueFields`, so a request without `sorting` pages; with a public list every unique field MUST be in `publicRead.list.fields`, because a cursor carries the sort values of the row it points at. An entity that declares cursor pagination and is built by `CRUD()` without `cursorIntegrity` fails construction.
- **Parameters.** The route takes `cursor` (the `endCursor` of the previous page) or `before` (the `startCursor` of the next one), and `limit`; the response carries `pageInfo` (`kind`, `startCursor`, `endCursor`, `hasNextPage`, `hasPreviousPage`) and no `rowCount`. A `sorting` MUST end with a unique field. `limit` and `pageSize` are bounded by `limits.maxPageSize`. `cursor` and `before` cannot be combined. A route built by `CRUD()` refuses `page` and `pageSize` outright with a 400 ("Fix: use limit with cursor or before from the previous page's pageInfo"), so a deep offset can never scan the list. Only a handler built directly with `createCrudHandlersInternal` keeps the lenient rule (`page`/`pageSize` refused only together with a cursor parameter); `CRUD()` sets `refuseOffsetParameters` to turn the strict rule on.
- **Restrictions kept.** Everything a public list enforces applies to every page: the anonymous policy and soft-delete filter, the resolved tenant scope, the projection (a filter, sort or `fields` outside it is refused like an unknown field), the query limits, the rate limit by client identity (each page is one request) and a cache partition that is never an authenticated one (the cursor is part of the cache key). `fullText` search and the list hooks are still refused.
- **Binding.** A cursor is signed with `cursorIntegrity` and bound to the entity and route, the exposure (`public` or authenticated), the filters, `fields` and consistency class, the sort order, the resolved scope and the digest of the policy bundle. A cursor minted on an authenticated route is refused on the public route of the same entity and the other way round; so is a cursor of another entity, another tenant, another order, filter or projection. A cursor that is malformed, truncated, altered, signed by a key that is not current or previous, expired (`cursorTtlMs`) or without an expiry when one is configured is refused with HTTP 400 and the same restart message, which names nothing about the row or the field. An empty cursor value is no cursor.
- **Document and client.** The generated document lists `cursor`, `before` and `limit` instead of `page` and `pageSize`, and `pageInfo` instead of `rowCount`, for public and authenticated lists alike. The typed client returns the typed `pageInfo` and refuses paging parameters the route does not take before sending.
