---
"@xonava/core": minor
"@xonava/adapters": minor
---

Strict mutation authority is now the default.

- `createOperationContext` resolves `requireMutationPlan` to `true` unless you pass `requireMutationPlan: false`. A mutation whose authorizer allows it without an authorization plan (`{ allowed: true }`) now fails with `ForbiddenError` before it runs, and nested operations inherit the setting. Return a restricted plan, or `createUnrestrictedMutationPlan({ identity, scope, writableFields })` (`@xonava/core/security`) where full row authority is intended. To keep the previous lenient behaviour for an environment, set `requireMutationPlan: false` explicitly. Reads are unaffected.
- Atomic-batch mutations are refused under strict mode with a `ConfigurationError` that names `unconstrainedCommands`, before the authorizer runs, unless the definition declares `unconstrainedCommands: true`: an explicit acknowledgement that its opaque commands are not constrained by any authorization plan. A flagged batch runs only if its authorizer allows it without a plan; any mutation plan is still rejected for an atomic batch. The flag must be the boolean `true` and is accepted only on atomic-batch mutation definitions, and in the `atomicBatch` fallback of a standard mutation; anywhere else `validateOperationDefinition` throws a `ConfigurationError`. With `requireMutationPlan: false` the flag is not needed.
- The generic CRUD handlers (`create`, `update`, `delete`) now return an explicit unrestricted plan limited to the entity's declared fields on providers with interactive transactions, so they keep working under the new default; their atomic-batch (D1) fallback declares `unconstrainedCommands: true`. The decision is otherwise unchanged: ABAC is still enforced by the handlers.
