---
"@xonava/core": minor
"@xonava/adapters": minor
---

An ABAC list route can now push the requested `fields` down to the database. Declare `list: { abacProjection: "pushdown" }` on the entity (default `"full"`, so nothing changes unless you set it) and a list request that names `fields` reads only those columns, the sort fields of a cursor route, the foreign keys an `include` needs, the primary key and version, and every column named by the conditions of the module's read policies that carry `fieldAccess.read`. The response is byte-identical to a full read: masked and hidden fields stay so, and filter, search and sort denials still apply.

Fail closed: a name that is not a declared column, a policy condition that is not a well-formed predicate, a request without `fields`, and a `crud.list.projectResult` hook that does not declare `list.projectResultReads` all keep the full-row read. A pushed-down page is cached under a key that includes its read set. `@xonava/core/domain` exports `resolveAbacReadSet`, `collectPredicateFields` and `selectFieldReadPolicies`; `@xonava/core/entity` exports `EntityListReadConfig` and `assertEntityListRead`.
