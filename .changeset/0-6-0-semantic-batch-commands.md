---
"@xonava/core": minor
"@xonava/testing": minor
---

Add semantic atomic-batch commands, so an atomic-batch operation can run under a mutation plan. This is the core command model and plan enforcement; database adapters translate the commands in a later change.

- **Command set.** `@xonava/core/persistence` exports the closed, versioned `AtomicBatchCommand` union (`insert`, `update`, `delete`, `audit`, `outbox`, `idempotencyCommit`, `cacheGeneration`), constructors that validate and freeze (`insertCommand`, `updateCommand`, `deleteCommand`, `auditCommand`, `outboxCommand`, `idempotencyCommitCommand`, `cacheGenerationCommand`), `normalizeAtomicBatchCommand`, and the optional provider port `SemanticAtomicBatchProvider` (`capabilities.semanticAtomicBatch`, `executeSemanticAtomicBatch`) with `supportsSemanticAtomicBatch`.
- **Opt in with `commands: "semantic"`.** An atomic-batch definition that declares it returns these commands from `prepare()`. Core re-validates every command, accepts a restricted or unrestricted mutation plan, lets an insert or update set only `writableFields`, requires an insert's values to satisfy the plan's row predicate, and adds the plan's row predicate (and the update post-image residual) to every update and delete condition, using the same helpers as plan-constrained repositories. `commands: "semantic"` together with `unconstrainedCommands` is a `ConfigurationError`, as is a semantic definition on a provider without the capability. Opaque atomic batches are unchanged.
- **`@xonava/testing`:** `createInMemorySemanticBatchProvider` (the all-or-nothing reference provider) and `runSemanticAtomicBatchContractTests`, the contract the PostgreSQL, MySQL and D1 adapters will pass.
