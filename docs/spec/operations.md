# Operations

## Scope and definition

An operation definition declares identity, input/output validation, authorization requirements, budget, required services/capabilities, handler, hooks, and effects. Creation MUST reject invalid or contradictory definitions.

Inputs are validated before handler behavior. Authorization plans are created from trusted context and attenuated for nested operations. A repository constrained by an authorization plan passes the underlying `rowCount` through unchanged when its re-check keeps every row of the page, and omits it when the re-check drops a row; applying a plan to a list result keeps `rowCount` as the result returned it. Strict mutation authority is the default from 0.5.0: a mutation whose authorizer returns `{ allowed: true }` without a plan fails with `ForbiddenError` before it runs (reads are unaffected). `createUnrestrictedMutationPlan({ identity, scope, writableFields })` (`@xonava/core/security`) makes full row authority an explicit, core-issued decision: only the `writableFields` allow-list is enforced, and results are not projected; a restricted plan runs as before. Only an explicit `requireMutationPlan: false` on `createOperationContext` opts out and restores the lenient behaviour, in which a mutation allowed without a plan runs with no row or field constraint. The resolved value is a concrete boolean on every run, and nested operations inherit it. Opaque atomic-batch commands cannot be constrained, so every mutation plan, the unrestricted one included, is rejected for them whatever the mode; a definition with `commands: "semantic"` is constrained by its plan instead ([semantic atomic-batch commands](#semantic-atomic-batch-commands-normative)). Under strict mode an atomic-batch mutation therefore runs only if its definition declares `unconstrainedCommands: true`, an explicit acknowledgement that no authorization plan constrains its commands, and its authorizer allows it without a plan; without the flag it is refused with a `ConfigurationError` that names it, before the authorizer runs. The flag must be the boolean `true` and is accepted only on atomic-batch mutation definitions (and on the `atomicBatch` fallback of a standard mutation, which follows the same rule); anywhere else it is a `ConfigurationError`. With `requireMutationPlan: false` the flag is not needed. Required services are capability-checked before use. Hooks receive only their declared context and MUST NOT gain mutable privileged persistence accidentally.

Raw provider access is not part of an operation definition. Infrastructure code obtains it with `issueRawDataAccessGrant({ kind: "infrastructure-raw", datasourceKey, justification, reviewKey })`, which returns a frozen grant registered in a module-private set and bound to one datasource; `openRawDataAccess(grant, datasourceKey)` opens it and throws `ForbiddenError` for anything that is not a core-issued grant (plain objects, spread copies, JSON round-trips, `Object.create(grant)`, casts) or for a grant bound to another datasource. No operation context exposes the issuing factory.

## Execution and effects

Execution MUST use an active attenuated context. Deadlines, cancellation, nested budgets, and authorization MUST be checked at defined boundaries. Effects MUST be registered only while the collector is active and drained at most once. A committed primary mutation followed by a non-atomic effect failure MUST be distinguishable from an uncommitted operation failure.

Transport parsing and response formatting are outside the operation.

Nested operations MUST consume from the enclosing budget/deadline and MUST NOT amplify authority. Cancellation prevents new work but cannot retroactively undo a committed transaction. Atomic effects are submitted inside the provider transaction/batch; post-commit effects expose warning/failure semantics separately.

## Nested operations (normative)

An operation's `execute` context exposes `invoke(definition, input)`. The child inherits identity, scope, correlation, signal, and deadline, runs its own authorization against the unconstrained persistence of the parent's run, and counts against `maxNestingDepth`. When the parent runs in a transaction the child joins it: the child's writes and durable effects commit or roll back with the parent, and the child's post-commit work (its `afterCommit` hooks and best-effort effects) runs only after the parent commits, reporting failures on the parent's outcome. A child that manages its own transaction retries or uses an atomic batch cannot join a transaction. A parent whose child failed, or is still running when `execute` returns, MUST NOT commit. When the parent's `execute` fails, its running children are cancelled through their signal and awaited (bounded by the parent's deadline) before the transaction ends. Once the parent's `execute` has ended, a joined child's persistence fails closed with `OperationContextInactiveError` and new `invoke` calls are refused. A child's `afterCommit` runs after the parent commits under the same rules as a top-level `afterCommit`; re-queuing a child's post-commit work never throws after commit. Read operations may invoke only read operations. `createOperationInvoker(environment)` composes top-level operations that each own their transaction.

### Nested atomicity: abort-parent (normative)

A nested operation MUST NOT open its own transaction and MUST NOT commit on its own: its writes, audit rows, outbox records and commit markers become durable only when the root operation's transaction commits. The invariant is `abort-parent`: any failure of a nested operation aborts the root operation, and the root transaction rolls back, discarding the writes of the root, of every nested operation and of every post-commit effect they registered. This holds at every nesting depth.

Catching a nested failure does not change this. A parent whose `execute` catches a child's error and continues still fails when `execute` returns, with `ConfigurationError` ("cannot complete after a nested operation failed"), and the root rolls back, including writes the parent itself made before or after the child ran. A parent that wants to survive a failing child MUST run it as a separate top-level operation through `createOperationInvoker`. A provider without interactive transactions (D1) cannot join a parent's transaction, so such a nested composition is refused before anything is written.

Savepoints are not provided: a joined child cannot roll back its own writes while the parent continues. Adding opt-in savepoints on PostgreSQL and MySQL later would not change this contract for operations that do not opt in, and a provider without them (D1) would refuse the opt-in at construction.

Traceability: `nestedAtomicityContract.test.ts` (core) and the nested-atomicity integration suites on PostgreSQL, MySQL and D1.

The order of an operation's boundaries, including idempotency, commit and post-commit work, is specified in [operation ordering](operation-ordering.md).

The request's `signal` and `deadline` bound the operation together with the environment's: the run aborts when either signal aborts and expires at the earlier deadline.

## Deadlines and cancellation on every port (normative)

Every I/O port method accepts an `IoContext` (an optional cancellation `signal` and an optional `deadline`), and an expired deadline or an aborted signal MUST fail the call before its I/O starts. The failure is the one the pipeline already uses: `CancelledError` (or the framework error the signal was aborted with, such as a `TimeoutError`) for an abort, `TimeoutError` for an expired deadline. One function, `assertIoActive(io, clock)`, applies both checks and is the same implementation behind `assertExecutionActive`; an absent `io` is unbounded.

Where the `io` goes is fixed per port style and never mixed within one port:

- **Positional.** An optional trailing parameter after every existing parameter, optional ones included: `findById(id, io?)`, `update(id, data, options?, io?)`, `claim(key, owner, leaseMs, maxAttempts?, io?)`, `runInTransaction(work, options)` carries it as `options.io`. Every port whose methods take keys, records or scalars uses this: persistence repositories, the cache adapter, the rate-limit store, the idempotency ports (including finalization and retention), the outbox sink and store, the event publisher (`publish(envelope, signal?, io?)`), the inbox, the audit sink and retention port, the lease port, the job progress and retention ports, the workflow store and its signal retention port, the sequence store, the temporal history store and the atomic-batch execution methods of a provider (`executeAtomicBatch(plan, io?)` and `executeSemanticAtomicBatch(items, io?)`, which the atomic-batch pipeline passes its run's `io` to).
- **Args field.** An optional `io` field of the single arguments object. Used only where every method takes one `XxxArgs` object: the job store and the schedule store (`claimDue({ ..., io })`).

Core MUST NOT rely on an adapter honouring `io`. The guard `guardIo(port, IO_PORT_SPECS.<port>, { clock, io })` returns the port with every declared method wrapped: it merges the bound and per-call `io` (both signals apply, the earlier deadline wins), runs `assertIoActive`, rejects without calling the adapter on failure, and otherwise passes the merged `io` at the declared slot (nothing is added when there is no `io`). A method added to a port without a declared slot fails to compile. The guard applies where core holds an adapter:

- an operation's persistence view: user code (before hooks, `execute`, nested operations) receives the provider through `guardPersistenceIo`, so every repository call, `runInTransaction` and atomic-batch execution of a run fails once the run's signal aborts or its deadline passes, and carries the run's `io`; the raw transaction provider is kept for infrastructure because adapters resolve their database session from that exact object;
- the run's transaction: `runInTransaction` always receives the run's `io` in `TransactionOptions.io`, beside the `timeoutMs` derived from the remaining deadline;
- the audit and outbox sinks the pipeline writes;
- the job, schedule and workflow dispatchers, the outbox and inbox delivery runners and the retention runner, through their stop signal (`signal`), and the HTTP write handler's rate limiting and idempotency acquisition, through the request's signal and deadline;
- rate limiting (`io` on `checkRateLimit`/`enforceRateLimit`; a cancelled caller is never waved through by `fail-open`), sequence allocation (`request.io`) and temporal reconstruction (`options.io`).

A stop signal gates taking new work, not recording finished work. A dispatcher or runner whose stop signal has fired claims nothing and makes no store call for a claimed job that has not started its handler (the reservation is left to its lease, which costs no attempt); a handler that is already running still records its outcome, and a claimed workflow instance is handed back (its attempt returned) rather than abandoned. An idempotency reservation is gated only when it is taken; completing, renewing and abandoning one already held are never refused. The atomic-batch execution methods take no `io` yet.

Adapters MAY forward `io.signal` to their driver. Whether a driver can cancel in flight, and what each shipped adapter does, is listed in [known limitations](../KNOWN-LIMITATIONS.md#deadlines-and-in-flight-cancellation); an adapter that cannot cancel in flight MUST still fail before the I/O, which core's guard already guarantees for every call that reaches it through an operation, dispatcher or runner. Conformance: `runIoDeadlineContractTests` (`@xonava/testing/contracts/io-deadline`) runs against the PostgreSQL, MySQL and D1 job, schedule and workflow stores.

## Errors and conformance

Invalid definitions/input are validation; denial authorization; missing service capability/configuration; deadline/cancellation execution failure; closed/disposed/drained effects stable lifecycle errors. Conformance covers ordering, hook trust boundaries, nested attenuation/budgets, cancellation/deadline, atomic and post-commit effects, committed-effect failure, and telemetry redaction.

Traceability: `packages/core/src/operation`; operation and adversarial suites.

## Post-commit outcome contract (normative)

Once an operation's business transaction (or atomic batch) has committed, best-effort post-commit work — `onBusinessResult`, `afterCommit` hooks, and best-effort effects — MUST NOT turn the operation into an error, in either pipeline. A caller that saw an error would retry and duplicate a committed mutation. Each such failure MUST instead be reported through telemetry (`operation.effect.failure`), the optional `onCommittedEffectFailure` environment handler (whose own failures are ignored), and `runOperationDetailed().postCommitEffectFailures` (at most 100 retained records per operation). Work that must not be lost belongs in the transactional outbox (`addDurableEffect`).

When an atomic-batch `after` (representation) hook fails after the batch committed, there is no correct result to return: the pipeline throws `OperationCommittedEffectError` with `committed: true`, `operationId`, and the committed result. Callers and transports MUST treat it as committed and MUST NOT retry the mutation.

## Read exposure (normative)

Every read operation (`kind: "read"`) MUST declare `exposure: "internal" | "protected" | "public"` (`ReadOperationExposure`, `@xonava/core/operation`) from 0.5.0, so that a missing authorizer can no longer silently mean "public". Validation fails with a `ConfigurationError` that names the operation and the allowed values when `exposure` is missing or is any other value.

- `protected` is the normal case: an authorizer is required, and validation fails with a `ConfigurationError` without one.
- `public` is deliberately open. An authorizer is optional; when present it still runs (for example to produce masking plans), and without one the read runs unauthorized, as reads without an authorizer did before.
- `internal` operations are callable only from server code and nested operations (`operation.invoke`). They MUST NOT be bound to an HTTP route, and an authorizer is optional.

A mutation MUST NOT declare `exposure` (a `ConfigurationError` otherwise): a mutation always requires authorization.

Compilation checks routes against the operation they bind. `compileFramework` reads the operation's registry entry, which `operationRegistration(definition, { definitionVersion })` (`@xonava/core/bootstrap`) derives from the operation definition (`operationKind` and, for a read, `readExposure`), and fails with a `ConfigurationError` that names the route and the operation when:

- a route binds an `internal` read (any route exposure);
- a public (unauthenticated) route binds a `protected` read or any mutation, or declares `mutation.allowed: true`;
- the operation's registry entry does not declare its `operationKind` (or a read does not declare a valid `readExposure`): a route to an operation that cannot be checked is refused.

An authenticated route may bind a `protected` or a `public` read, and a mutation. Route exposure (`RouteExposure`, `"authenticated" | "public"`) is a transport policy and is unrelated to `ReadOperationExposure`.

The CRUD list and detail handlers in `@xonava/adapters` run their reads as `internal` operations: the handler authorizes the request (module admission and ABAC) before it runs the read, and no route binds the operation.

## Idempotency policy (normative)

Every mutation operation (`kind: "mutation"`, standard or atomic-batch) MUST declare `idempotency` from 0.6.0 (`OperationIdempotencyPolicy`, `@xonava/core/operation`). It states how a transport obtains the idempotency key of the mutation, so a missing declaration can no longer silently mean "optional". The value is one of:

- `{ mode: "required" }`: the transport MUST be supplied a client key. The HTTP profile reads it from the `Idempotency-Key` header and refuses a write without one with `REQUIRED_HEADER_MISSING` (400).
- `{ mode: "derived", key: (input) => string }`: the key is `key(input)`, a deterministic function of the validated operation input (the input the operation runs with). A transport MUST refuse a client-supplied key rather than ignore it: the HTTP profile answers 400 `IDEMPOTENCY_KEY_NOT_ALLOWED`. The derived key is used exactly as a client key would be: the same scope, request fingerprint and store path, so two requests that derive the same key and differ in content conflict. `key` MUST return a non-empty string without leading or trailing whitespace that is at most 255 characters; anything else is a `ValidationError` raised before any idempotency I/O. The input is therefore resolved before the reservation is taken, from the request alone: a transport MUST refuse (a `ConfigurationError` at build time) a `derived` operation whose input needs a read of the existing record, so a retry of a committed write replays even when the record is gone.
- `{ mode: "forbidden" }`: the operation is not idempotent by key. A transport MUST refuse a supplied key (HTTP: 400 `IDEMPOTENCY_KEY_NOT_ALLOWED`) and MUST NOT acquire a receipt.

A read MUST NOT declare `idempotency` (a `ConfigurationError`, even when the value is `undefined`). A mutation whose `idempotency` is missing, is not an object, has an unknown `mode`, or declares `derived` without a `key` function is a `ConfigurationError` that names the operation and the allowed modes. An unknown property of the policy is a `ValidationError`.

The policy governs how a transport obtains the key. An operation invoked outside a transport (a nested operation through `operation.invoke`, or a job handler) is not subject to it and takes no key. The transport-level switch `scope.idempotency` of the CRUD and write-handler configuration was removed in 0.6.0: a configuration that still sets it is a `ConfigurationError` that names `idempotency` on the operation definition as its replacement. The built-in CRUD create, update and delete operations declare `{ mode: "required" }`.

A route binding does not restate the policy: the route-level `mutation.idempotencyRequirement` was removed in 0.6.0, and a route definition that still declares it (any value, `"optional"` included) is a `ConfigurationError` from `compileFramework` that names `idempotency` on the bound operation as the replacement. The invariant manifest reports the bound operation's policy mode (`required`, `derived` or `forbidden`) as the route's idempotency requirement.

## Semantic atomic-batch commands (normative)

An atomic-batch mutation MAY declare `commands: "semantic"`. Its `prepare()` (and `addCommand`) then produce values of a closed, versioned command set instead of opaque adapter values. Opaque batches (no `commands`) are refused under strict mutation authority (below) and run only with `requireMutationPlan: false`.

**The command set (version 1).** Every command is plain data with `version: 1` and a `kind`:

- `insert`: an entity reference and `values`;
- `update`: an entity reference, `id`, optional `expectedVersion`, non-empty `values`, optional `condition`;
- `delete`: an entity reference, `id`, optional `expectedVersion`, optional `condition`;
- `audit`, `outbox`, `idempotencyCommit`, `cacheGeneration`: the audit record, outbox record, idempotency commit and cache generation tag the batch already carries.

A `condition` is a `PredicateNode`. An entity reference names the entity (`name`, optional `namespace`), its `primaryKey`, optional `versionField` and the closed list of its `fields`. A command that names a field outside that list, sets `undefined`, sets the primary key or version column on an update, carries an unknown key, kind or version, or uses a condition with an unknown operator MUST be refused with a `ValidationError`. `expectedVersion` requires a `versionField`.

**Validation.** The core constructors (`insertCommand`, `updateCommand`, `deleteCommand`, `auditCommand`, `outboxCommand`, `idempotencyCommitCommand`, `cacheGenerationCommand`) validate and freeze. A command carries no brand, so the pipeline MUST validate again before execution and hand the provider a fresh, frozen copy built from own data properties only; a hand-built object, an accessor, an inherited property, a symbol key or a value mutated after construction never reaches the provider. A provider MUST validate again at execution.

**Authorization.** For a semantic definition the authorizer's plan is enforced by core before the provider is called:

1. A mutation plan is accepted, restricted or unrestricted. A plan whose scope, identity or operation kind does not match the operation is refused exactly as for any other operation. Under strict mutation authority an allowed decision without a plan is still `ForbiddenError`; `requireMutationPlan: false` lets a planless batch through with no row or field constraint.
2. An `insert` or `update` MAY set only the plan's `writableFields` (`ForbiddenError` otherwise). An `insert`'s values MUST satisfy the plan's required resource predicate, decided by the same evaluator the standard path uses for post-image checks.
3. An `update`'s condition becomes the conjunction of the command's own condition, the plan's required resource predicate (the mandatory predicate and the mutation-predicate dynamic facts) and the post-image residual of the mandatory predicate for the written values; a `delete`'s condition becomes the conjunction of its own condition and the required predicate. The caller's condition is only ever a conjunct, so no condition can OR around the plan. A written value that leaves the mandatory predicate UNKNOWN, or false for every row, is refused with `ForbiddenError`.
4. `audit`, `outbox`, `idempotencyCommit` and `cacheGeneration` are not row writes and pass through.

An unrestricted plan adds no row condition and enforces only `writableFields`. The semantic path reuses the enforcement the standard path uses for plan-constrained repositories; it is not a second implementation, and the differential suites require both to accept and refuse the same writes.

**Definition rules.** `commands` is accepted only on atomic-batch mutations and only as `"semantic"`. `unconstrainedCommands` was removed in 0.6.0: a definition that still declares it (on an atomic-batch mutation, a standard mutation or the `atomicBatch` fallback) is a `ConfigurationError` that names the removal. Under strict mutation authority (the default) an opaque atomic-batch mutation is refused with a `ConfigurationError` that names `commands: "semantic"` as the replacement, before authorization and preparation; with `requireMutationPlan: false` an opaque batch runs as before (a plan is still rejected for it). A standard mutation's `atomicBatch` fallback takes `commands: "semantic"` the same way.

**Provider port.** A provider offers the optional capability `capabilities.semanticAtomicBatch: true` and `executeSemanticAtomicBatch(commands)`. It receives the already constrained, validated, frozen list: the prepared commands first, then the definition's audit record, outbox records and the idempotency and cache-generation commit markers as commands. It MUST apply the list atomically, all or nothing, and return one result per command, positionally, of the same `kind`; an insert, update or delete result is `{ affectedRows }`. A conditional `update` or `delete` whose row, condition or `expectedVersion` does not match MUST fail the whole batch and roll everything back (it MUST NOT report success with zero rows); the failure is a `ConflictError`. A definition with `commands: "semantic"` run against a provider without the capability is a `ConfigurationError`, raised before authorization and before `prepare`. `prepared.verify` receives the results of the prepared commands only. Malformed provider results after the batch committed raise `OperationCommittedEffectError`.

**Tenant-scoped providers.** `createTenantScopedPersistenceProvider` forwards `executeSemanticAtomicBatch` and attenuates every command before the first reaches the adapter, with the rules the opaque batch applies: a row-writing command must name an entity whose reference carries a `tenantField` (a global entity is refused); an insert has the tenant injected or verified; an update or delete has the tenant predicate ANDed into its condition and an update may not set the tenant field; audit and outbox records are bound to the tenant; cache tags and idempotency scopes must be tenant-owned. A violation is a `TenantScopeViolationError` before any I/O.

**Adapter translation.** PostgreSQL and MySQL run the list in one interactive transaction (the capability is offered on the provider outside a transaction only); D1 runs it as one `db.batch`. An insert is `INSERT`; an update or delete is `WHERE pk = ? [AND version = ?] AND <condition>` (an update also increments the version and is bounded below the safe-integer maximum), with the condition compiled by the repositories' predicate compiler and values passed through the repository's column mapping. An update or delete that does not affect exactly one row is a `ConflictError`. D1's `batch()` cannot stop on an affected-row count, so each update or delete is followed by the existing mutation-assertion guard insert (CHECK `expected_affected_rows = changes()`), which fails the batch and rolls everything back; D1 therefore needs `mutationAssertionTable` for updates and deletes and refuses them without it before any I/O. Audit, outbox, idempotency receipts and cache generations reuse the writes the standard and opaque paths perform, and the adapter needs the matching table or store configured. Conformance evidence: the `batch.semanticAtomic` check. The guard rows a D1 batch writes (the mutation-assertion and idempotency-commit rows of `idempotency_assertions`, stamped with `created_at_ms` since migration `0012`) are never read by a batch, and the framework deletes them only through the opt-in `assertionRetentionPrune` (a window in epoch milliseconds, at most `limit` rows per call); a prune cannot change the outcome of a batch in flight.

Traceability: `semanticAtomicBatch.test.ts`, `atomicBatchCommands.test.ts` and `semanticBatchPlan.differential.test.ts` (core); `runSemanticAtomicBatchContractTests` (`@xonava/testing`), which a database adapter passes to claim the capability.

## Removed: `retryable-transaction` execution (normative)

`execution: { kind: "retryable-transaction" }` was removed in 0.5.0; whole-operation retry below replaces it. A definition that still declares it fails validation with a `ConfigurationError` that names the replacement, before any other check (a runtime check for JavaScript callers; the type is gone for TypeScript ones). Declare `atomicity: { kind: "standard", mode: "required", retry: { maxAttempts, on } }` instead. The two differ in what a retry reacts to: the removed mode retried any `RetryablePersistenceError`, whereas `retry` reads only the failure's `classification` and retries the classes listed in `on`, so an unclassified retryable error is no longer replayed.

## Whole-operation retry (normative)

`atomicity: { kind: "standard", mode: "required", retry: { maxAttempts, on, backoff } }` replays the whole attempt when it fails before its transaction commits. `retry` leaves the full `execute` context available because everything an attempt stages is discarded.

- `maxAttempts` is an integer from 1 to 10 and counts the first attempt. `on` is a non-empty subset of `deadlock`, `serialization_failure` and `lock_timeout`; `unique_violation` and `unknown` are never retry triggers. A malformed declaration, `retry` without `mode: "required"`, or `retry` combined with an atomic-batch fallback or atomic-batch atomicity is a `ConfigurationError` at definition time. `backoff` is `{ initialMs, maxMs, multiplier, jitter }` (defaults 25, 500, 2 and `"equal"`) and reuses the resilience backoff policy (`computeBackoffDelayMs`).
- The decision reads only the failure's `classification` (see [errors](../reference/errors.md)); core holds no driver knowledge. An attempt is retried only when it certainly did not commit: `execute` or any earlier or later in-transaction step threw (the provider rolled the transaction back), or the provider reported `TransactionRolledBackError` at COMMIT. Any other failure after the callback returned has an unknown commit outcome and is never retried; a retry never follows a commit.
- The retry loop wraps steps 3 to 11 of the [operation ordering](operation-ordering.md): each attempt begins a new transaction and re-runs authorization, `before` hooks, `execute` (reads included), post-image checks, `after` hooks, audit, outbox append and commit markers. Per-attempt state is rebuilt, so an outbox record, audit record, best-effort effect, commit marker or nested-invocation state staged by a failed attempt cannot reach the next one or run after commit. A single statement is never retried on its own.
- The idempotency reservation (step 1) is held across attempts, never re-acquired. Post-commit work (step 12: `onBusinessResult`, `afterCommit`, best-effort effects) runs once, after the attempt that committed.
- Between attempts the operation waits the backoff delay on the injected clock when it is a `TimerClock` (otherwise the global timer). It stops at once when the signal is aborted (rejecting with the cancellation error) and surfaces the last failure instead of waiting when the delay would reach the deadline. Each retry emits an `operation.transaction.retry` telemetry event carrying `attempt`, `nextAttempt`, `maxAttempts`, `classification` and `delayMs`.
- A nested operation joined to its root never retries on its own and its own `retry` declaration is ignored there: its failure aborts the root, and the root's retry replays the root and every child. A composed top-level operation (`createOperationInvoker`) retries as a root.
- A provider without interactive transactions (D1 atomic batch) is refused with a `ConfigurationError` when the operation runs, rather than silently not retrying. An atomic batch has no transaction to replay, deadlocks and serialization failures do not occur there, and re-submitting a batch that carries an idempotency-reservation fence could not be proven safe.

## Effect typing: retry-safe and commit-only (normative)

An effect an operation issues has one of two kinds, declared by a descriptor that core issues. A kind is never a string a caller can supply: `retrySafeEffect({ name, run })` and `commitOnlyEffect({ name, run })` (from `@xonava/core/operation`) return frozen descriptors that core registers in a module-private `WeakSet`. A literal, a spread copy, a JSON round trip, a prototype-derived object, a proxy, a function or a cast is refused with `UntypedEffectError` (`UNTYPED_EFFECT`) by every registration point, whatever `strictEffectTyping` is set to. `name` is a label of 1 to 128 characters used in failure reports; it carries no authority. An invalid `name` or `run` is a `ConfigurationError` when the descriptor is issued.

| Kind | When it runs | Under whole-operation retry | Use for |
|---|---|---|---|
| `retry-safe` | When `await operation.addEffect(effect)` is called: inside the attempt, before commit. It receives `RetrySafeEffectContext` (`operationId`, `correlationId`, `request`, `services`, `signal`, `deadline`), no persistence. | Runs once per attempt that issued it: N attempts, N runs. It MUST be idempotent. | Idempotent work whose repetition is harmless, such as cache invalidation keyed by a generation. In-transaction writes belong in `execute`: the rollback already makes them retry-safe. |
| `commit-only` | Deferred to step 12 of the [operation ordering](operation-ordering.md), after the business commit, with the `PostCommitContext`. | Discarded when its attempt is rolled back or retried; only the committed attempt's effects run, each exactly once. | Work that MUST NOT run twice or before commit, such as an external notification. Anything that must survive a crash belongs in the outbox (`addDurableEffect`). |

- `addEffect` is on the mutation context, the atomic-batch preparation context and the post-commit context. It is asynchronous: await it. A retry-safe effect that throws fails the attempt like any other error in `execute` (the attempt is retried only when the failure carries a configured classification). A retry-safe effect is not run once the run is cancelled or past its deadline, and is refused with `EffectRegistrationClosedError` after the attempt's transaction has closed, including from a post-commit context.
- A commit-only effect that cannot be deferred is refused with `EffectNotDeferrableError` (`EFFECT_NOT_DEFERRABLE`, `details.reason`) at registration, and never runs early or twice. Reasons: `deferred-execution-unavailable` (the run lacks the `deferredExecution` runtime capability) and `deferred-budget-exhausted` (1000 deferred effects per run). A registration on a run that was already disposed, for example through a context leaked from a rolled-back attempt, fails with `EffectCollectorDisposedError` for both kinds.
- Every attempt owns a fresh effect collector. A commit-only effect issued by an attempt that failed, was rolled back at COMMIT or was retried is discarded with it; a nested operation joined to its root hands its commit-only effects to the root, so a root retry discards them too and its retry-safe effects run again in each root attempt.
- Outbox records (`addDurableEffect`, `addOutboxRecord`) are staged inside the transaction and roll back with it: they are retry-safe by construction and need no descriptor. Core's own audit write is a core-issued commit-only effect.

### `strictEffectTyping`

`strictEffectTyping` is on by default since 0.7.0, as `requireMutationPlan` has been since 0.5.0. Unless the environment sets `strictEffectTyping: false`, the untyped `addBestEffortEffect(name, fn)` fails closed with `UntypedEffectError` (the effect never registers) on the mutation, preparation and post-commit contexts. Only an explicit `false` opts out; `undefined`, `true` and any other value are strict. The flag is resolved to a concrete boolean when the run context is built, and nested operations inherit the resolved value. No framework code needs the opt-out: core issues its own effects (the audit write) as typed commit-only effects.

- **0.7.0 (default).** Strict. Migrate `addBestEffortEffect(name, fn)` to `await addEffect(commitOnlyEffect({ name, run: fn }))`, which behaves identically after commit (order, failure reporting, retry discarding; a differential test pins it), or set `strictEffectTyping: false` to keep the untyped call.
- **`strictEffectTyping: false`.** Untyped effects keep their 0.6.x behaviour: `addBestEffortEffect` is exactly a `commit-only` effect with the legacy errors (`RuntimeCapabilityError`, `ConfigurationError` at the budget).

Traceability: `operationEffect.test.ts`, `effectTyping.test.ts` and `atomicBatch.preconditionsAndResults.test.ts` (core); `assertEffectTypingUnderDeadlockRetry` in `wholeOperationRetry.integration.test.ts` for PostgreSQL and MySQL, which counts runs under a real deadlock retry; the semantic atomic batch effect test on D1, which has no retry.

## Business actions (normative)

A business action is a domain verb on a module, such as `approve`, `reject` or `ship`, that is authorized by its own grant and is not an `update` of the row. `createFrameworkWriteHandler` accepts `action: "create" | "update" | "delete" | <business action name>`.

**Name.** A business action name matches `/^[a-z][a-zA-Z0-9_-]{0,63}$/` and MUST NOT be `read`, `manage`, `create`, `update` or `delete`. The handler checks this at construction and throws `ConfigurationError` otherwise.

**Route binding.** The handler normalizes its request against `requestNormalization.routeBindings[routeKey]`. The optional `routeKey` argument defaults to `action`. The binding map is the five CRUD bindings plus any number of additional bindings keyed by string. A `routeKey` with no binding is a `ConfigurationError` at handler construction, never at request time. The binding's `operationKey` MUST equal the handler definition's `key`, as for CRUD.

**Authorization.** The action string is the only thing that grants a business action:

- The ABAC catalog (`defineAbacModule`) lists the action, and policies grant it by naming it in `payload.actions` (`validatePayloadAgainstCatalog` rejects unknown actions). A policy that lists `approve` and not `update` admits `approve` and refuses `update`; a policy that lists `update` and not `approve` does the reverse. There is no implicit `update`, in either direction.
- Module admission (`authorizeFrameworkModule`, `assertFrameworkAuthorization`) passes the action string to `enabledModuleActions` and to the ABAC collection-action check. An `enabledModuleActions` list that contains `manage` allows every action, business actions included; this existing behaviour is unchanged. Module admission is applied in tenant scope only, as for CRUD.
- A deny policy on the action wins by the usual tier rules, and field write restrictions (`fieldAccess.write`) are resolved for the business action's own policies.
- The business operation enforces the write by calling `operation.enforceAbac.enforce(action, record, changedFields)`, which reaches `AbacAuthorizer.assertWrite` and `enforceAbacWrite` with the action as a plain string. `evaluateWriteConditionTruth` special-cases only `create`, so a business action is evaluated like `update`: an UNKNOWN condition fails closed (an allow grants nothing, a deny applies), and the field-write tier and the record decision are checked against both the pre-image (`existing`) and the post-image.
- The bundle is resolved on every request and its `securityDigest` is part of the idempotency fingerprint. Revoking a grant by issuing a new bundle refuses the next call, and a receipt created under the old bundle is not replayed under the new one.

**Idempotency and rate limits.** The idempotency scope (`<scopeId>:<moduleKey>:<action>:principal:<identity>`, where `<scopeId>` is the request's execution scope id `fscope:v1:...` for every scope kind, tenants included), the idempotency fingerprint and the rate-limit key (`<scopeId>:<moduleKey>:<action>:<principal and ip>`) all include the action. A key used for `approve` is therefore independent of the same key used for `update`: it cannot replay the other action's response. Reusing a key for a different `approve` request is a 409 conflict.

**Atomicity.** A business action is an ordinary standard or atomic-batch mutation. Its audit record, outbox records and idempotency receipt commit with the business change and roll back with it.

**Reserving fields (`protectedFields`).** `CRUD(definition, { update: { protectedFields } })` lists entity fields that only a business action may change. A generic update whose patch contains any of them, including a patch produced by `transformInput`, is refused with `ForbiddenError` (403). The names MUST be entity fields; `CRUD()` throws `ConfigurationError` otherwise. They are added to the always-protected set (primary key, tenant field, version field, `immutableFields`).

Traceability: `packages/adapters/src/http/createFrameworkWriteHandler.ts`, `packages/adapters/src/http/crud.ts`, `packages/adapters/src/http/__tests__/businessActionWrites.test.ts`.
