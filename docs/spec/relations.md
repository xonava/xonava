# Relations and authorized includes

## Scope

An entity MAY declare relations to other entities, by key, and its list and detail reads MAY accept `include` to attach related rows to the result. This page defines what a declaration means, how an include is authorized, how it is bounded and how it is served. It is additive: an entity without `relations` and `includes` behaves exactly as before. Writes, nested writes, joins that cross a persistence boundary, and aggregates over relations are outside it.

## Declaring relations

- `relations` maps a name to `{ kind, target, localKey, targetKey }`. `kind` is `one-to-one`, `many-to-one` or `one-to-many`. `target` is a function returning the compiled target definition, so definitions can refer to each other and to themselves. `localKey` is a field of this entity, `targetKey` a field of the target.
- The relation name MUST NOT collide with a field of the entity. Both keys MUST exist, and their types MUST be comparable without coercion: text kinds (string, uuid, enum) with each other, number kinds (number, integer) with each other, and datetime, date and boolean only with the same kind. `json` keys are refused. A key match is exact by kind and value; the framework never coerces.
- A to-one relation (`one-to-one`, `many-to-one`) that finds more than one target row for one parent is a `ConfigurationError` at read time: the declaration promised uniqueness.
- A relation is not authorization. Declaring it grants nothing.

## Allowlisting includes

- `includes: { list?: string[], detail?: string[] }` is the per-route allowlist of include paths (`posts`, `posts.author`). A path is relation names joined by `.`. Every ancestor of a listed path MUST be listed too, so the allowlist states every hop the route may take.
- A route without an allowlist accepts no `include`. A request that sends `include` to such a route, sends it twice, sends it empty, or sends a malformed or unlisted path is answered 400. This is a behavior change for a client that sent a stray `include` to a route that ignored it before.
- The `include` parameter is comma-separated, at most 512 bytes and 16 paths. A cycle (`user.posts.author.posts`) is legal only as far as the explicit allowlist and the depth limit allow.
- A route that does not exist for a relation (a to-one relation needs the target's `detail` route, a to-many relation its `list` route), a target with representation hooks (`crud.detail` or `crud.list` `projectResult`) or a target with `readAudit` but no audit sink factory is a `ConfigurationError` when `CRUD()` is built.

## Authorization

Every distinct target entity of a request is authorized before the root is read, by the path the target's own read route uses:

1. The target's module capability and ABAC bundle are resolved for the caller (`enforceReadAccess`). A target the caller may not read at all (module disabled, no bundle) refuses the whole request with 403; no root row is returned. A response never reveals a partial tree.
2. The target's ABAC read scope and structural scope (tenant, application or platform scope and the soft-delete filter) are applied as a trusted predicate on every lookup, together with the key match. Tenant-scoped targets run on tenant-scoped persistence; a target without a tenant field in a tenant-scoped context is refused (fail closed), and every returned row's tenant is re-checked.
3. Rows the target's row predicate denies are omitted: a to-one relation of a parent whose target row is denied is `null`, a to-many relation lists only the readable rows. This matches a list read, which also omits rows its predicate denies instead of failing.
4. Fields the caller may not read, and masked fields, follow the target's field plan exactly as in its own read. A parent whose `localKey` was projected away (field policy, or `fields` on a list) is not followed: the relation is `null` or `[]` and nothing is looked up. A list whose `fields` drops a key an included relation needs is 400.
5. Operation-plan reads use `createPlanIncludeReader` (`@xonava/core/operation`), which reuses `createPlanConstrainedPersistenceProvider` and `applyAuthorizationPlanToResult`; it verifies the plan is a genuine read plan whose tenant matches the persistence, and a forged, spread or cast plan is refused.

Included rows are never cached with the root: the cache holds the root only and includes are attached after a cache hit. A read audit for a target writes one `<resource>.readList` record per target with metadata `{ via: "include", resultCount }`, best effort like other read audits.

## Budget

One budget covers the whole include tree of a request. `includeLimits` overrides the defaults per entity; values above the ceilings are refused at definition time.

| Limit | Default | Ceiling | Meaning |
|---|---|---|---|
| `maxDepth` | 2 | 4 | Longest include path |
| `maxRelations` | 5 | 16 | Distinct paths in one request |
| `maxQueries` | 8 | 32 | Lookups against persistence |
| `maxFanout` | 50 | 1000 | Included rows under one parent |
| `maxRows` | 500 | 10000 | Included rows in total |

Exceeding any limit is a `ValidationError` (400) and no partial body is sent. The budget is counted while the lookups run, so the limit holds before the data is held in memory beyond one page.

## No N+1

Each include node is served by batched lookups: one `in(targetKey, keys)` read per node, in chunks of at most 100 keys and pages of at most 100 rows, sorted by the target primary key ascending. The number of reads on the included table does not grow with the number of parent rows. The executor validates what the reader returns (key and row kinds) and fails closed on a reader that returns rows for keys it was not asked about.

## OpenAPI and typed client

A route with an allowlist documents the `include` query parameter (`style: form`, `explode: false`, an array of the allowlisted paths, with `x-xonava-include-limits` when the entity overrides the budget) and its success schema becomes `<entity>DetailWithIncludes` / `<entity>ListWithIncludes`, with one schema per path (`<entity>DetailWithIncludes.posts.author`). Relation properties are optional, a to-one relation is `oneOf [schema, null]`, a to-many relation an array. Entities without allowlists produce the same document as before.

`createCrudClient` takes `include` in the options of `get` and `list`, refuses a path the entity does not allowlist before sending, and sends the comma-separated parameter. The relation shapes are typed through the optional type argument (`get<{ posts: CrudRelationMany<Post> }>(id, { include: ["posts"] })`), because the definition's type does not carry a relation's target type.

## Evidence

Unit tests cover declaration, allowlist, plan, executor and plan reader. HTTP tests cover authorization, tenant scope, cycles, budgets and cache. Integration tests on PostgreSQL, MySQL and D1 cover tenant-scoped and application-scoped includes (an application caller's own rows only, batched lookups, another application's rows absent) and the cross-scope 403 in both directions. A differential test proves an include returns exactly what separate authorized reads return across policy variants and tenants. Integration suites on PostgreSQL, MySQL and D1 prove tenant scope, batching and the same differential on real databases.
