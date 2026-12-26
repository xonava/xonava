# Transactions and optimistic concurrency

## Scope and requirements

An atomic transaction MUST make all included state changes visible together or none of them. Failure before commit MUST roll back the unit. Verification MUST use an independent connection/runtime where durable visibility is claimed.

Nested transaction behavior MUST be declared: true savepoint/nesting, join-existing, or unsupported. An implementation MUST NOT report independent commit when work actually joins an outer transaction. Isolation/locking requirements MUST be negotiated before execution; unavailable requirements produce capability failure.

## Optimistic concurrency

A versioned mutation MUST condition on the expected version and advance the version only on success. A stale version MUST produce a conflict and MUST NOT partially apply effects. When authorization facts can change concurrently, authorization predicates and the mutation MUST be one conditional atomic decision.

A delete that carries an expected version follows the same rule on every provider. When the delete matches no row, the repository MUST distinguish the cause: if a row with that identity (within scope and authorization predicates) still exists with a different version, the result is `OPTIMISTIC_CONCURRENCY_FAILED` and the row is untouched; if no such row exists, the result is `NOT_FOUND`. An idempotent delete forgives only the missing row, never a stale version. `deleteWhere` with an expected version applies the same distinction to its filter: rows match the filter but not the version is `OPTIMISTIC_CONCURRENCY_FAILED`, no row matches the filter is `NOT_FOUND`. Over HTTP the first case answers 409 and the second 404. `deleteWhere` without an expected version MAY take `maxRows` (a positive safe integer; any other value is a `ValidationError`): it then deletes at most that many matching rows and `deletedCount` is the number it deleted, so a count below `maxRows` means no match is left. Absent, it deletes every match.

Exactly one concurrent mutation for a shared expected version may succeed. A retry MUST reread/re-authorize and use the new version; blind automatic replay is forbidden.

## Atomic effects and crash behavior

Idempotency receipt, audit, outbox, and cache-generation effects declared atomic with a mutation MUST commit or roll back with it. Crash recovery MUST yield either the committed state or a replayable uncommitted state, never an ambiguous partial outcome.

## Errors and conformance

Stale versions are conflict, invalid versions validation, unavailable transaction/isolation capability configuration/capability failure, and transient provider faults retryable only when normalized safely. Conformance covers rollback, commit visibility, independent verifier connections, concurrent winners, TOCTOU authorization, every atomic side effect, termination at named failpoints, fresh-process replay, and repetition thresholds.

Traceability: provider transaction/OCC/race/crash suites.

## Commit outcome classification

Providers MUST distinguish a transaction that definitely did not commit from one whose outcome is unknown. A serialization failure or deadlock reported at COMMIT, for which the database guarantees rollback, SHOULD be raised as `TransactionRolledBackError` (a `RetryablePersistenceError`); the operation pipeline may then re-run the transaction. A lost connection or timeout during COMMIT has an unknown outcome and MUST NOT be raised as `TransactionRolledBackError`.

A provider that recognises the database failure behind a persistence error MUST report it as a stable, detail-free `classification` on the error: `deadlock`, `serialization_failure`, `lock_timeout`, `unique_violation` or `unknown`. `PersistenceError`, `RetryablePersistenceError` (and so `TransactionRolledBackError`) always carry the field, `unknown` when the failure is not positively recognised; `ConflictError` and `TimeoutError` carry it only when recognised (a unique violation, a lock that could not be acquired). The class is derived from engine codes (SQLSTATE or error number) found along the error's bounded `cause` chain, never guessed from free text where a code exists, and never carries driver messages, SQL, parameters or values. The error type is unchanged by the classification: a deadlock stays a `RetryablePersistenceError` and a unique violation a `ConflictError`.

## Transaction deadline

`TransactionOptions.timeoutMs` bounds a whole transaction. Providers that declare `capabilities.transactionTimeouts` MUST enforce it inside the database (for example `SET LOCAL statement_timeout` or a transaction timeout) and roll back when it elapses. A provider refuses a `timeoutMs` that is not a whole number from 1 to 2 147 483 647 before it opens the transaction. When the provider declares the capability, the operation pipeline sets `timeoutMs` to the operation's remaining execution deadline (or the operation's own smaller value), so a hung statement cannot outlive its request.

## Not provided

These are decided out of scope; adapters fail closed rather than emulate them.

- **Interactive transactions on D1.** D1 offers no interactive transactions, only an atomic batch of statements. The D1
  adapters declare `interactiveTransactions: false`; an operation that requires an interactive transaction fails with a
  `ConfigurationError` when it runs, and a mutation that defines an atomic-batch form runs as one atomic batch instead.
- **A bounded `COMMIT` on MySQL.** MySQL has no server-side limit on the duration of `COMMIT`, and cancelling a `COMMIT`
  from the client leaves its outcome unknown. When the MySQL adapter declares `transactionTimeouts` (it is given a kill pool), the
  timeout bounds the statements of a transaction, not its `COMMIT`; a `COMMIT` that does not return is classified as an unknown outcome, never as a rollback.

## Savepoints (normative)

A persistence provider that is inside an open interactive transaction may implement `SavepointProvider.runInSavepoint(work, { io })` (`@xonava/core/persistence`). It declares `capabilities.execution["transaction.savepoint"]` with status `proven`; `supportsSavepoints(provider)` is true only when the declaration and the method are both present, and `declaresSavepoints(root)` is what an operation checks before any I/O. A declaration is a claim: certification requires conformance evidence for the guarantee `transaction.savepoint`.

- The root provider has no `runInSavepoint`; only the provider handed to `runInTransaction`'s callback has it.
- `runInSavepoint` issues `SAVEPOINT`, runs `work` with a provider on the same connection, then `RELEASE SAVEPOINT`. When `work` or the release fails it issues `ROLLBACK TO SAVEPOINT` and `RELEASE SAVEPOINT`, leaves the transaction usable and rethrows the original error.
- When the rollback fails the provider throws the error made by `savepointRollbackFailure(cause, classification)`; core recognises only errors made by it (a look-alike is not fatal) and fails the operation.
- An aborted or expired `io` is refused before `SAVEPOINT`.
- The tenant-scoping wrapper forwards `runInSavepoint` and attenuates the savepoint's provider to the same tenant.
- PostgreSQL and MySQL implement it (`runDrizzleSavepoint`). D1 declares the claim `unsupported` and has no method: an atomic batch has no transaction to hold a savepoint, so an operation that opts in is refused before any I/O.

Evidence: the `transaction.savepoint` scenarios in `adapterGuarantees.ts` (rollback drops only the failed step, release joins the transaction, nested levels, no savepoint on the root provider), run by the PostgreSQL and MySQL conformance suites.
