# Bootstrap and compiled plans

## Scope and requirements

Bootstrap MUST validate definitions, dependencies, capability requirements, formats, guarantees, and readiness before exposing a runtime plan. Compilation MUST be deterministic for the same valid registry and MUST fail closed on missing/contradictory requirements. The sealed plan is the runtime authority; adapters MUST NOT recompile policy ad hoc.

Runtime registration and readiness MUST not allow an implementation to claim an unproven capability.

Bootstrap MUST refuse a caller-supplied format registry that over-claims a framework format, that is, one declaring a different `formatVersion` or extra readable versions than the runtime's built-in registry for that format; custom formats are unaffected.

Dependency graphs MUST reject missing nodes and cycles and produce deterministic order. Registries MUST reject duplicate stable identities. Runtime bindings MUST match compiled route/entity/operation requirements and must not mutate sealed definitions. Entity definitions that declare a resolved cache key prefix (`config.cache.keyPrefix`) MUST have an application-unique prefix: compilation MUST fail with a configuration error naming both entities when two share one. Applications assembling compiled entity definitions directly SHOULD apply the same check (`assertUniqueEntityCachePrefixes`, `@xonava/core/entity`). Readiness changes after startup MUST be represented explicitly rather than silently serving with missing required dependencies.

A plan that declares a datasource MUST carry one readiness requirement per datasource, `framework-schema-version:<datasource key>`, and the runtime MUST NOT become READY until a startup check with each of those keys has passed against that datasource's framework schema version table; a passed check for one datasource MUST NOT satisfy another. Code that has no READY state (HTTP handlers, stores) MAY take a schema guard that runs the same check once, remembers only success and fails closed otherwise. The requirement MUST NOT be satisfiable by a caller-supplied readiness claim or declared by an application definition, and there is no opt-out. A failing check MUST leave the runtime SEALED.

The same plan MUST also carry one readiness requirement per datasource, `framework-idempotency-scopes:<datasource key>`, satisfied only by a passed startup check that found no idempotency or job row of that datasource whose scope is still in the encoding removed in 0.5.0 (`tenant:...`, or the bare job scopes `platform` and `system`). The check MUST fail closed with an error that names `migrateLegacyIdempotencyScopes` and MUST NOT be satisfiable by a caller-supplied readiness claim or declared by an application definition.

## Module catalogs

Applications own their module registrations, capability mappings and initial grants. The compiler
already rejects routes, operations and policy keys that do not reference each other, and policy
normalization rejects actions and fields missing from a module catalog (see
[security](security.md)). A separate catalog-introspection or module-descriptor API is not planned
before `1.0.0`: it would duplicate application-owned mappings, and adding an action must never widen
existing grants implicitly. The decision is revisited if pilot applications show registration drift
that these checks do not catch.

## Errors and conformance

Definition/dependency/format/guarantee contradictions are configuration failures before readiness. Runtime capability loss is readiness/dependency failure. Conformance covers duplicates, missing dependencies, cycles, deterministic plans, mutation resistance, capability mismatch, format/guarantee checks, binding, and readiness transitions.

Traceability: `packages/core/src/bootstrap`; compiler lifecycle/readiness tests and API tests.
