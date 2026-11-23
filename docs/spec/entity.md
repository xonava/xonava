# Entity model

## Data model

An entity definition declares stable name/identity, fields/scalars, scope, lifecycle, classification, capabilities, versioning, persistence/read-model metadata, and policy hooks. Compilation MUST validate identifiers, field collisions, scopes, transitions, dependencies, and runtime requirements, then produce an immutable plan.

## Requirements and errors

Default cache key prefixes and tags are namespaced by module and persistence namespace; an explicit cache key prefix MUST be unique across the application, and a duplicate is a configuration failure naming both entities. Core exports `assertUniqueEntityCachePrefixes`/`assertUniqueCacheKeyPrefixes` (`@xonava/core/entity`) for bootstrap; entity registries that accept compiled entity definitions (the Drizzle PostgreSQL, MySQL and D1 registries) MUST enforce it at registration, before recording the entity, using the entity's resolved `cache.keyPrefix` (entities with caching disabled and bare persistence descriptors are exempt). `CRUD()` MUST run the same check over the definition it is given and the `resources` listed in its runtime, so a duplicate among them fails construction; applications whose `CRUD()` calls do not share one resource list SHOULD call the helper over the full set themselves. Runtime MUST execute the compiled plan rather than reinterpret untrusted metadata. Create/update/read projection MUST enforce field rules and scope. Invalid definitions fail before readiness; invalid lifecycle transitions and values fail without partial mutation. A field of type `custom` with a `durableCodec` is refused at definition time: the persistence mappings do not apply durable codecs on write or read, so accepting it would persist unencoded values. Applying codecs in the persistence mapping is out of scope for `1.0`; applications encode such values in `transformInput` and decode them in `projectResult` and `projectCommittedResult`.

## Evolution and conformance

Definition changes that alter durable formats, identity, or policy require explicit migration/version decisions. Conformance covers valid/invalid definitions, immutability, lifecycle, scope, classification, fields, capability requirements, and read-model binding. Traceability: `@xonava/core/entity`; E1/S1.
