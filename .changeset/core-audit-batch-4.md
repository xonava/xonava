---
"@xonava/core": patch
---

Core audit fixes, batch 4:

- ABAC: each bound of a `between` clause is validated as a value of the field, so a policy using `between` no longer fails its whole bundle.
- `projectResponseRecord` checks own properties only, so an entity field named like an `Object.prototype` member no longer leaks into a response.
- Nested operations: `abandon()` always gives cancelled children at least `NESTED_ABANDON_GRACE_MS` to settle, even when the run deadline has already passed.
- `guardPersistence` guards a method reached through `Object.getOwnPropertyDescriptor`.
- `before`, `after` and `afterCommit` hooks are checked to be functions when an operation definition is validated.
- A job cannot be enqueued with `maxAttempts` 2147483647, which is the stored "use the definition" sentinel.
- A schedule lease-renewal failure keeps the store's error as its cause.
- A failing `countWithoutAuthority` and a thrown workflow claim are reported instead of being read as zero or counted silently.
- Workflow: a step error that carries the code `CANCELLED` is recorded as `STEP_CANCELLED` and fails the workflow instead of cancelling it. Each version deferral emits `workflow.dispatch.version_deferred`.
- Cache: an `undefined` resolver result is returned without being cached.
- `compileFramework` refuses a caller format registry that claims a framework format reads or writes a version the runtime registry does not support.
- Scoped persistence refuses `delete` and `deleteWhere` on an append-only entity, and rejects an atomic batch item of unknown kind.
- An authorized execution plan's copy of a framework-built mandatory predicate keeps its trusted brand.
- A versioned codec's `readableVersions` array is frozen.
