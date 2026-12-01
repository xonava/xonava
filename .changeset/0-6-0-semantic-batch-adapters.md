---
"@xonava/core": minor
"@xonava/adapters": minor
"@xonava/testing": minor
---

Translate semantic atomic-batch commands in the PostgreSQL, MySQL and D1 adapters, move the CRUD handlers onto them, and remove `unconstrainedCommands`.

- **Breaking: `unconstrainedCommands` is removed** from `AtomicBatchOperationDefinition`, the standard mutation's `atomicBatch` fallback and the validator. A definition that still declares it is a `ConfigurationError` naming the removal. Under strict mutation authority (the default) an opaque atomic-batch mutation is now always refused with a `ConfigurationError` that names `commands: "semantic"`; with `requireMutationPlan: false` opaque batches run as before.
- **Migrating.** Declare `commands: "semantic"` on the definition (or on the `atomicBatch` fallback) and return commands built with `insertCommand`, `updateCommand` and `deleteCommand` (plus the audit, outbox and receipt commands) instead of adapter-bound values. Return an explicit plan from the authorizer (`createUnrestrictedMutationPlan` for a row-unconstrained handler). If you cannot migrate yet, create the operation context with `requireMutationPlan: false`.
- **Adapters.** `createDrizzlePersistenceProvider` for pg, mysql and d1 report `capabilities.semanticAtomicBatch` and implement `executeSemanticAtomicBatch`: pg and mysql in one transaction, d1 in one `db.batch` with the mutation-assertion guard, so a conditional update or delete that matches no row fails the whole batch with `ConflictError` (d1 needs `mutationAssertionTable` for updates and deletes). Pass `auditTable`, `outboxTable` and `mapOutboxRecord`, `idempotencyTable`, and `tagGenerationTable` (pg) or `tagGenerationStore` (mysql) to use the matching commands.
- **Tenant scope.** `createTenantScopedPersistenceProvider` forwards the capability and attenuates every command (tenant injected or verified on insert, ANDed into update and delete conditions, audit, outbox, cache tags and idempotency scopes checked) before any I/O. `AtomicBatchEntityRef` gains an optional `tenantField`.
- **Behaviour change: an empty CRUD update is refused.** A CRUD update with nothing to change (body `{}`, or only undefined or stripped fields) is now a 400 `VALIDATION_ERROR` before any batch or transaction on every dialect. The interactive path used to accept it on a versioned entity as a version bump, and fail in the database on an unversioned one.
- **CRUD handlers.** The built-in create, update and delete handlers use semantic commands for their atomic-batch fallback, and `allowCrudMutation` returns the unrestricted plan on every provider, so D1 CRUD now enforces writable fields.
- **`@xonava/testing`:** `runSemanticAtomicBatchTypedTests` (type mapping, version chains, rollback of mixed batches, tenant isolation), and the `batch.semanticAtomic` conformance check, which the release check requires of every built-in adapter.
