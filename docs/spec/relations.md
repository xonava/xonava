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
| `concurrency` | 1 | 8 | Sibling relations of one level read at the same time. 1 reads them one after another. It helps over a pool with spare connections; inside one transaction the statements still run in turn. The result and the other limits are the same for any value. When one relation fails, the ones already started finish and the error of the first relation in plan order is the one reported |
| `keysPerQuery` | 100 | 100 | Keys in one batched `in` lookup. Lowering it sends smaller statements and more of them; every chunk counts against `maxQueries`. The ceiling is the repository's `maxInValues`. |
| `pageSize` | 100 | 100 | Related rows in one page of one lookup. Lowering it reads more, smaller pages; every page counts against `maxQueries`. The ceiling is the repository's page size. |

On D1, which allows 100 bound parameters in one statement, a batched lookup of more than 10 keys binds them as one JSON parameter, so `keysPerQuery` leaves room for the tenant, policy and paging values.

Exceeding any limit is a `ValidationError` (400) and no partial body is sent. The budget is counted while the lookups run, so the limit holds before the data is held in memory beyond one page.

## No N+1

Each include node is served by batched lookups: one `in(targetKey, keys)` read per node, in chunks of at most 100 keys and pages of at most 100 rows, sorted by the target primary key ascending. The number of reads on the included table does not grow with the number of parent rows. The executor validates what the reader returns (key and row kinds) and fails closed on a reader that returns rows for keys it was not asked about.

## OpenAPI and typed client

A route with an allowlist documents the `include` query parameter (`style: form`, `explode: false`, an array of the allowlisted paths, with `x-xonava-include-limits` when the entity overrides the budget) and its success schema becomes `<entity>DetailWithIncludes` / `<entity>ListWithIncludes`, with one schema per path (`<entity>DetailWithIncludes.posts.author`). Relation properties are optional, a to-one relation is `oneOf [schema, null]`, a to-many relation an array. Entities without allowlists produce the same document as before.

`createCrudClient` takes `include` in the options of `get` and `list`, refuses a path the entity does not allowlist before sending, and sends the comma-separated parameter.

### Typed relations

The definition's type carries what the declaration says, so the client types the result of an include without a type argument:

- `defineEntity` infers `relations` as a `const` type: each relation's name, its `kind` (cardinality) and its target. The target is the return type of the lazy `() => Target` thunk, so a cycle (`user.posts` and `post.author`) needs no special form. `includes` is inferred as the literal paths of each route. The two types are the eighth and ninth type parameters of `CompiledEntityDefinition` and `defineEntity`, and live under a type-only key (`RELATION_TYPES`); nothing about them exists at runtime.
- `client.<resource>.get(id, { include: ["author", "posts"] })` takes `include` as a `const` array of the route's allowlisted paths (`list` uses the list allowlist, `get` the detail allowlist). A path outside the allowlist, a path of a route that allowlists none and a path on a definition without relations are compile-time errors, in addition to the runtime refusal.
- The result carries exactly the relations asked for, each present and not optional (the server attaches every requested relation): a to-one relation (`one-to-one`, `many-to-one`) is `CrudRecord<TargetDetail> | null`, a to-many relation (`one-to-many`) is `readonly CrudRecord<TargetList>[]`. The record shapes are the readable shapes the client already uses for the root (every field optional, masked fields may be strings). A nested path (`posts.comments`) types the second hop on the related record the same way, to any depth the allowlist reaches (the grammar caps a path at four relations). The recursion follows the path literals, never the relation graph, so a cyclic definition costs no more than its longest path.
- A path implies its ancestors only at the declaration (the allowlist must list every ancestor); the client types what it is given, so `["posts.comments"]` alone yields `posts` with `comments` inside.

TypeScript infers type parameters all or none: when `defineEntity` is called with explicit row type arguments (`defineEntity<Row, Create, Update>(...)`, the common form) the relation and include types are not inferred and stay empty, so a typed `include` is refused at compile time. There are two ways to carry them:

1. Pass them as the eighth and ninth type arguments (`defineEntity<Row, Create, Update, Row, Row, unknown, unknown, Relations, Includes>`). When two definitions refer to each other, name the relations in type aliases with `RelationTo<kind, TargetDefinition, localKey>` and annotate the definitions, because a cycle cannot be inferred through explicit arguments.
2. Keep the explicit type argument on the read as an override: `get<{ posts: CrudRelationMany<Post> }>(id, { include: ["posts"] })`. `include` is then a plain string list checked at runtime only. The override is the second overload; without an explicit type argument a typed read never falls through to it, so a bad path is still a compile-time error.

## Evidence

Unit tests cover declaration, allowlist, plan, executor and plan reader. HTTP tests cover authorization, tenant scope, cycles, budgets and cache. Integration tests on PostgreSQL, MySQL and D1 cover tenant-scoped and application-scoped includes (an application caller's own rows only, batched lookups, another application's rows absent) and the cross-scope 403 in both directions. A differential test proves an include returns exactly what separate authorized reads return across policy variants and tenants. Integration suites on PostgreSQL, MySQL and D1 prove tenant scope, batching and the same differential on real databases.
