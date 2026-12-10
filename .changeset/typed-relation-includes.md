---
"@xonava/core": patch
"@xonava/adapters": patch
---

The typed CRUD client infers included relations. `defineEntity` carries each relation's name, cardinality and target type (through the lazy `() => Target` thunk, so cycles work) and the route include allowlists as literal types, in two new type parameters of `CompiledEntityDefinition` and `defineEntity`. `client.get(id, { include: ["author", "posts"] })` then returns `author: Author | null` and `posts: Post[]`, nested paths such as `posts.comments` are typed to the depth the allowlist reaches, and a path outside the route's allowlist does not compile. Types only: no runtime change. `CrudRecordWith` now makes requested relations required (the server always attaches them). TypeScript infers type parameters all or none, so a definition declared with explicit row type arguments passes the relations and includes as the eighth and ninth type arguments, or keeps using the explicit type argument of `get` and `list` as an override. New types: `RelationTo`, `NoRelations`, `NoIncludes`, `RELATION_TYPES` (`@xonava/core/entity`), `CrudIncludedRelations`, `CrudIncludePaths` (`@xonava/adapters/client`).
