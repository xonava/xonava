---
"@xonava/core": minor
"@xonava/adapters": minor
---

Read operations must declare `exposure`.

- Every operation definition with `kind: "read"` now requires `exposure: "internal" | "protected" | "public"` (`ReadOperationExposure`, exported from `@xonava/core/operation`); a missing or other value is a `ConfigurationError` naming the operation and the allowed values. `protected` requires an authorizer. `public` is deliberately open: an authorizer is optional, and one that is present still runs. `internal` operations are callable only from server code and nested operations, and may not be bound to a route. A read that used to rely on a missing authorizer must now declare `exposure: "public"` (or `"internal"`), and a read with an authorizer declares `"protected"`.
- A mutation must not declare `exposure` (a `ConfigurationError`): mutations always require authorization.
- `compileFramework` checks each route against the operation it binds. Register operations with the new `operationRegistration(definition, { definitionVersion })` (`@xonava/core/bootstrap`), or set `operationKind` and `readExposure` on the registry entry. Binding an `internal` read to any route, binding a `protected` read or a mutation to a public route, allowing mutations on a public route, or binding an operation whose registry entry does not declare its `operationKind` is a `ConfigurationError` naming the route and the operation.
- The CRUD list and detail handlers in `@xonava/adapters` run their reads as `internal` operations (the handler authorizes before it runs them). Their behaviour does not change.
