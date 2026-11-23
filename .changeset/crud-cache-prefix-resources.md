---
"@xonava/adapters": patch
---

`CRUD()` checks explicit entity cache key prefixes over the resources it is given. A new optional `resources` runtime option lists the other compiled entity definitions served alongside the one being built; `CRUD()` runs the same `assertUniqueEntityCachePrefixes` check the Drizzle registries run and refuses construction with the same `ConfigurationError` when two entities share an explicit prefix. Pass the same list to every `CRUD()` call of the set. A definition repeated in the list is one resource, not a duplicate of itself, and a resource that is not a `defineEntity()` result is refused. Before, a duplicate between `CRUD()` resources was detected only when they were also registered in a Drizzle registry.
