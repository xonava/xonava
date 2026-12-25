# Writing and testing an adapter

1. Select the neutral contract and read its normative specification.
2. Import only its public `@xonava/core/<capability>` entry point.
3. Map provider operations and errors without weakening semantics.
4. Declare only capabilities the implementation actually guarantees.
5. Add provider-local unit/integration tests.
6. Run shared conformance suites.
7. Add race and crash/replay tests for concurrency/durability.
8. Produce source-bound certification evidence.

For HTTP, translate request data to canonical operation input and map canonical output/errors back to HTTP. Do not place request/response objects in core operations.

## Provider obligations added by the core hardening

- **Commit outcome.** Classify transaction failures with the callback's completion: a serialization failure or deadlock reported at COMMIT is `TransactionRolledBackError`; any other COMMIT failure keeps an unknown outcome; raw driver errors are always normalized (`classifyTransactionFailure`).
- **Transaction deadlines.** Declare `capabilities.transactionTimeouts` only when `TransactionOptions.timeoutMs` is enforced inside the database (PostgreSQL: `SET LOCAL statement_timeout`); statement timeouts map to `TIMEOUT`.
- **Access mode.** Honour `accessMode: "read only"`; the operation pipeline requests it for transactional reads.
- **Predicate text semantics.** Compile predicates with the engine's dialect (`postgres`, `mysql`, `sqlite`) so string comparison is case-sensitive and code-point ordered regardless of column collation. MySQL schemas may opt into direct comparison (`mysqlBinaryCollation: true`, which keeps character-column indexes usable) only after `assertMySqlBinaryCollation`; in that mode text literals still carry an explicit `utf8mb4_0900_bin` collation, so they compare the same way whatever the connection collation. That check requires MySQL 8.0+ and a NO PAD binary collation: it rejects PAD SPACE `utf8mb4_bin`, which treats `'a'` and `'a '` as equal. To migrate, run `ALTER TABLE t MODIFY c VARCHAR(n) CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_bin` (keep the column's existing type and nullability). Temporal, enum, and numeric columns compare natively ([predicates](../spec/persistence/predicates.md#temporal-columns)). Repositories put predicates in WHERE through `compileWhere`, which keeps comparisons visible to the planner; `compile` wraps the root in `COALESCE(..., FALSE)` for callers that negate or project it. A custom `predicateCompiler` passed to a repository only needs `compile`; repositories use its `compileWhere` when it has one. A `DrizzlePredicateCompiler` subclass that overrides `compile` keeps control of WHERE clauses, because the inherited `compileWhere` then delegates to the override. Every compiler must pass the shared differential tests in `packages/testing/integration/shared/predicateParity.ts` and `richParity.ts`.
- **Job release.** Implement `JobStore.release` so a worker can hand back a job it cannot run without consuming an attempt.
- **Outbox provenance.** Give outbox tables a `provenance` column; sinks write it as framework-owned data.
- **Schemas.** Store constructors take the schema (and table names where needed) explicitly; nothing defaults to a test schema.

## Failure tests

`packages/testing/tests/faults` answers one question for every call the framework makes to a port: what if exactly this call breaks? It runs a flow once and records its calls. Then it runs the flow again from a fresh world for each call and each way to break it, and checks five rules. It is part of `npm test` in `packages/testing`; time and random values are faked, so nothing waits and every run is the same.

| Way | What happens |
|---|---|
| `fail` | the call throws before it does anything |
| `lost` | the call does its work, then throws: the answer is lost |
| `hang` | the call never answers, unless the signal or deadline it was given ends it |

A synchronous call, such as a metric, can only `fail`.

What may follow depends on the class of the method in `docs/governance/port-classes.json`: `extra` (the work is right without it), `safety` (it decides whether the work may happen) or `data` (it is the work). `npm run verify` fails for a port or method that has no class, and for one that no longer exists.

1. A broken `extra` changes neither the answer nor what is saved, and does not block the work.
2. After a broken `safety` or `data` call, success is reported only for work that is saved, with the right answer, and what commits together is saved together or not at all.
3. When the fault is gone, a retry with the same idempotency key, or the next delivery, leaves the work done exactly once and gets the right answer.
4. No response carries the text of the injected error.
5. No rejection stays unhandled.

To add a flow, add a `Flow` to `crudFlows.ts`, `workerFlows.ts` or `compositeFlows.ts`:

- `world(recorder)` builds a fresh world: `itemWorld` gives an entity with its handlers over the real D1 stores on SQLite, committing in one `batch` or in one `transaction`. Wrap every other port the flow uses with `recorder.wrap(port, { name, ports })`, where `ports` names its interfaces in the table. What `world` itself does is not recorded.
- `act` does the work once and says what the caller sees. It is called again for the retry.
- `state` reads what is saved, past the recorder, as groups in the order they commit. A group is one unit.

Run it with `npx vitest run tests/faults -t "<flow>"`. `FAULTS_LOG=<file>` writes the calls of each flow to a file. A finding reads `update (batch) / idempotency.complete#1 / lost: retry: ...`: the flow, the call, how it was broken, the rule and what was seen. Fix it where it comes from. A gap that has to stay goes into `allowedGaps.ts` with its reason; an entry that no longer happens fails the test.
