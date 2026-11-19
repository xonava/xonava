# Operation API

The root `@xonava/core` and `@xonava/core/operation` expose `createOperation`, `runOperation`, detailed outcomes, contexts, services, deadlines, budgets, resources, and invocation. Define validation/authorization/capabilities before the handler. Build services with `createOperationServices`, create only the phase-specific context exposed to hooks, and inspect detailed outcomes when post-commit warnings matter. `OperationCommittedEffectError` means primary state committed while a non-atomic effect failed; do not retry it as though no mutation occurred.

## Invariant manifest

`compileInvariantManifest({ plan, operations })` from `@xonava/core/operation` returns a versioned (`manifestVersion: 1`), deep-frozen description of the guarantees each entry point relies on. It is an inspection view, not a second source of truth: it reads the validated `OperationDefinition` (`runner.definition`) for transaction and retry, audit, outbox, `afterCommit` hooks, the authorization port, security sensitivity, runtime capabilities and data access, and the `CompiledFrameworkPlan` for each route's policy key, idempotency requirement and scope resolution and for each operation's declared capabilities and guarantees.

- One entry per route (`route:<routeKey>`), plus one per operation that no route binds (`operation:<key>`, with `entryPoint: { boundByRoute: false }`). Entries are sorted by id.
- Optimistic concurrency is reported as `occ: { declaredAtOperation: false, enforcedBy: "per-write-call" }`: it is enforced per write call on versioned entities, not declared per operation.
- Effects are the statically declared ones only: `outbox.required`, the number of `afterCommit` hooks and the declared required guarantees. Effects staged imperatively inside `execute()` (durable effects, outbox records, jobs and events) are not in the manifest.
- The compile fails closed with a `ConfigurationError` when a route's operation has no runner, two runners share a key, a runner is not in the plan, or a plan operation has no runner.
- `serializeInvariantManifest(manifest)` gives canonical JSON (sorted keys, byte-identical for the same input), suitable for a stored snapshot.
- `assertInvariantManifest(actual, expected)` is opt-in; bootstrap does not call it. It compares against a stored manifest (parsed JSON or an object) and throws a `ConfigurationError` listing the differing entries and fields by path, for example `route:create-order.operation.transaction.retry`. The message never includes values, policy conditions or input.
