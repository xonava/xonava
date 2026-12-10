# Operation ordering (normative)

This page fixes the order in which a mutation's boundaries happen and what is durable after each one. The order is a contract: an implementation MUST NOT reorder these steps, and the suites named at the end fail when it does. For the keywords MUST, MUST NOT and MAY see [normative language](normative-language.md).

## Standard (interactive transaction) pipeline

For a mutation with required idempotency on a provider with interactive transactions (PostgreSQL, MySQL), a run MUST proceed through these boundaries in this order. Steps 1 and 2 belong to the transport (the write handler); steps 3 to 12 are `runOperation`; steps 13 to 15 are the transport again.

A mutation with `idempotency: { mode: "derived" }` takes step 2 before step 1: its key is a function of the resolved input, so the input is resolved first, from the request alone, and a failure there has no reservation to release. A derived write handler MUST NOT read the existing record to build its input (a build-time `ConfigurationError`), so a retry whose row is gone or changed still replays. A `forbidden` mutation has no reservation: steps 1 and 14, and the receipt parts of steps 10 and 11, do not occur.

| # | Boundary | Durable after this step |
|---|---|---|
| 1 | Idempotency reservation (`acquire`, with a lease) | The reservation row only, in its own statement outside the business transaction. |
| 2 | Input and existing-record resolution | The reservation only. A failure here releases it (`abandon`). |
| 3 | Transaction begin | The reservation only. |
| 4 | Pre-image authorization (`authorization.authorize`, which yields the plan) | The reservation only. A denial rolls back and releases the reservation. |
| 5 | `before` hooks | The reservation only. |
| 6 | Mutation (`execute`), including joined nested operations and `retry-safe` effects (they run when issued, once per attempt) | Nothing: writes are uncommitted inside the transaction. |
| 7 | Post-image check (authorization dynamic-fact revalidation), then `after` (representation) hooks | Nothing. |
| 8 | Audit write (atomic or outbox audit) | Nothing: staged in the transaction. |
| 9 | Outbox append (durable effects) | Nothing: staged in the transaction. |
| 10 | Commit markers, including the idempotency commit receipt and cache generation bumps | Nothing: staged in the transaction. |
| 11 | Commit | The mutation, audit, outbox records and the idempotency commit receipt (`business-committed`), atomically. |
| 12 | Post-commit work: `onBusinessResult`, `afterCommit` hooks, `commit-only` and best-effort effects | As step 11. Failures are reported, never thrown (see [post-commit outcome contract](operations.md#post-commit-outcome-contract-normative)). |
| 13 | Response serialization and physical cache invalidation | As step 11. |
| 14 | Idempotency finalization (`complete`) | The replayable response; the reservation is `completed`. |
| 15 | Response returned | As step 14. |

Whole-operation retry (see [operations](operations.md#whole-operation-retry-normative)) wraps steps 3 to 11. When an attempt fails before commit with a configured classification, or the provider reports `TransactionRolledBackError` at commit, the run repeats steps 3 to 11 on a new transaction with fresh effect, audit, commit-marker and nested-invocation state, after a backoff bounded by the signal and deadline. Step 1 (the idempotency reservation) is held across attempts and not re-acquired, step 12 runs once after the attempt that committed, and an unknown commit outcome is never retried.

Consequences the implementation MUST preserve:

- Nothing durable beyond the reservation exists before step 11. A failure or crash at steps 3 to 10 leaves no business, audit, outbox or receipt row.
- The idempotency commit receipt is atomic with the mutation. A crash between steps 11 and 14 leaves a `business-committed` reservation: a retry MUST NOT re-run the mutation and MUST reconstruct the response from committed state or fail closed.
- Best-effort post-commit work (step 12) is lost on a crash after commit. Work that must not be lost MUST be an outbox record (step 9), which a relay delivers at least once after recovery.
- Finalization (step 14) happens AFTER post-commit work (step 12), not before it. Finalization failure never undoes a commit.
- A reservation whose run did not commit is released (`abandon`) on a handled failure, and otherwise expires with its lease so a retry can proceed. A crash never leaves a reservation that blocks retries past its lease.
- Cancellation and deadlines are checked between steps and never undo step 11.

## Atomic-batch pipeline (D1)

A provider without interactive transactions commits through one atomic batch. The order differs only where a transaction would otherwise be open: steps 4 and 5 run before any write and outside a transaction; step 6 is `prepare`, which only collects commands; steps 8, 9 and 10 become items of the same batch; step 11 is the single batch execution, which asserts the idempotency reservation token as part of the batch; `verify` and the `after` hooks run after the commit (a failure there is reported as `OperationCommittedEffectError` with `committed: true`); there is no separate post-image revalidation. Steps 12 to 15 are unchanged.

## Nested operations

A nested operation takes no boundary of its own: it runs inside step 6 of its root, its post-commit work joins step 12 of the root, and it never reaches step 11 by itself (see [nested atomicity](operations.md#nested-atomicity-abort-parent-normative)).

## Traceability

- `packages/core/src/operation/__tests__/operationBoundaryOrder.test.ts` records steps 3 to 12 through fakes.
- `packages/adapters/src/http/__tests__/operationBoundaryOrder.test.ts` records steps 1 to 14 through the write handler.
- `packages/testing/crash/operationBoundary.*.crash.test.ts` kill a process after steps 1, 6, 11, 12 and 14 on PostgreSQL, MySQL and D1 and assert the state a restart finds and the state after recovery. They replay the boundaries with raw SQL on one table set per run (the existing crash harness mechanism), not through the framework pipeline.
