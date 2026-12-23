---
"@xonava/core": minor
"@xonava/adapters": minor
---

Access through related rows: an entity can declare membership fields backed by a link table, and a policy can ask them
with the `includes` operator, on lists, single reads and writes on PostgreSQL, MySQL and D1. Additive: entities without
`memberships` behave as before. New exports: `Predicate.memberIncludes`, the `memberIncludes` predicate operator, the
`membership` catalog field type, `EntityDescriptor.memberships`, `widenProjection` and `stripWidenedFields`.
