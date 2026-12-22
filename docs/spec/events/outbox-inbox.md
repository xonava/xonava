# Outbox and inbox

An outbox record is written atomically with its originating state change. Claim ownership uses a lease and fencing token; only the current unexpired claimant can acknowledge delivery or reschedule. Redelivery is at-least-once and consumers must tolerate duplicates.

An inbox key binds consumer, message and execution scope. Claim, completion, retry and dead-letter transitions are conditional on current claim identity. Replaying an identical message is harmless; conflicting identity or fingerprint data is rejected.

## Delivery state machines (normative)

The transitions are defined once as pure functions in `@xonava/core/events` (`claimOutboxDelivery`, `markOutboxDeliveryPublished`, `recordOutboxDeliveryFailure`, `observeInboxRecord`, `claimInboxRecord`, `renewInboxClaim`, `acknowledgeInboxRecord`, `scheduleInboxRetry`, `deadLetterInboxRecord`, `replayInboxRecord`). Stores MUST apply them atomically against the current record and MUST NOT define their own transition rules.

- **Claimable:** `pending`, `retry_scheduled` once `nextAttemptAt` has passed, or `claimed` with an expired lease. Claiming increments `attempt` and issues a fresh token.
- **Fencing:** every transition after a claim requires the live, unexpired fence (`FencingToken`: resource `inbox:<scope>:<consumer>:<message>` or `outbox:<scope>:<message>`, the claim owner and token; `inboxClaimFence` / `outboxClaimFence` derive it from a claimed record); otherwise it fails with `FencedOutError` (`STALE_CLAIM`). A fence for another record, or for the other kind, is refused the same way. The stored record is unchanged: the claim still persists `token` and `owner`.
- **Failure:** a failure schedules a retry after the given delay, or dead-letters once `attempt ≥ maxAttempts`. Failure codes are stable identifiers (`[A-Za-z0-9][A-Za-z0-9_.:-]{0,63}`); anything else is recorded as `DELIVERY_FAILED`, so no free text reaches durable state.
- **Append:** idempotent; reusing a message id with a different idempotency key is a conflict.
- **Replay:** only `dead_lettered` inbox records replay, under a new generation, with a non-empty reason; history is preserved. A replay request carries `grant`, issued by `issueReplayGrant(plan, key)` from a mutation `AuthorizedExecutionPlan`. The grant is frozen, registered in core, and bound to one inbox key and to the plan's execution scope (`issueReplayGrant` throws `ForbiddenError` for a key in another scope); stores MUST verify it with `assertReplayGrant` and reject plain, copied, serialized, prototype-derived or cast objects and grants for another key. A replay is accepted only with such a grant: a request without one is refused with `ConfigurationError`, and a forged or mismatched grant with `ForbiddenError`. The former `authorized: true` boolean is removed and is never honoured, whatever else the request carries.

## Retention (normative)

A store MAY delete terminal delivery records. One prune call deletes at most its limit of records, judged against the database clock, and only these:

- **Outbox:** `published` records whose `publishedAt` is older than the published retention. Appending a pruned message id again starts a new delivery.
- **Inbox:** `processed` records whose `processedAt` is older than the processed retention, which MUST be at least the longest retry delay a runner schedules (`MAX_DELIVERY_RETRY_DELAY_MS`, seven days). A processed record is what makes a redelivered message a no-op, so a message redelivered after its record is pruned is processed again.

Pending, claimed, retry-scheduled and dead-lettered records MUST NOT be pruned; dead-lettered inbox records stay until they are replayed or removed by an operator. A record changed by a concurrent transition while a prune runs MUST be kept, concurrent prunes MUST be safe, and a transition MUST never act on a row that a prune removed: it either sees the record or sees none.

## Due discovery (normative)

A store MAY implement `listDue({ limit, now? })` on `OutboxStore` and `InboxPort`. It returns the `pending` and `retry_scheduled` records that are due at `now` (default: the caller's clock), at most `limit` (1 to 1000), ordered by `nextAttemptAt` ascending and then by key; a record with no `nextAttemptAt` is due at any instant and sorts first. `claimed`, `published`, `processed` and `dead_lettered` records MUST NOT be returned. Discovery is read-only: a relay claims each record it found with `claim`, which stays the one atomic, fenced transition, so a record that another relay claimed in between is simply not claimed. A store that does not implement it keeps working; a relay then enumerates through the admin `list`. The shipped stores serve it from a partial index over the open records, so an idle poll reads the open records only, however many delivered ones the table holds.

## Reference runners (normative behaviour)

`deliverOutboxMessage` and `consumeInboxMessage` run one message. Work is bounded to 80% of the lease. Errors a framework marks non-retryable dead-letter immediately; other errors back off under the serializable backoff policy (`ConsumerDefinition.backoff` when declared). Shutdown leaves a claim to lapse rather than recording a failure, unless the runner has a `releaseSignal`, which releases it without spending the attempt ([shutdown](../execution.md#shutdown-normative-opt-in)). A payload version the consumer does not accept backs off (bounded by the attempt limit) so a newer worker can take it. Delivery is at-least-once; the inbox makes the consumer's local effect exactly-once.

## Provenance

Outbox records carry the producing authority's provenance. `createEnvelopeFromOutboxRecord` rebuilds the publishable envelope and fails closed when provenance or producer identity is missing; it never invents authority.

An outbox record is classified at construction. A **durable** record (`NewDurableOutboxRecord`, built by `createDurableOutboxRecord`) requires a valid `DurableAuthorityProvenanceV1`; a missing or invalid one throws `ConfigurationError` when the record is built or registered (`addOutboxRecord`, `addDurableEffect`, `normalizeOutboxRecord`), not later at publication. An **internal** record (`NewInternalOutboxRecord`, `kind: "internal"`, built by `createInternalOutboxRecord`) carries no provenance, is read only by framework-internal consumers (for example the transactional audit write, `framework.audit.write`), and can never be rebuilt into an envelope: `createEnvelopeFromOutboxRecord` refuses it. A record with neither is rejected rather than treated as durable. The Drizzle sinks re-check this (only internal records store a null `provenance`), and the publication check stays as defence in depth. `NewOutboxRecord` is a deprecated alias for the union and is removed in 0.5.0.

## Batch forms (optional)

- `OutboxSink.appendMany(records)` stages the records in order and MUST agree with calling `append` for each one: a replay of the same event is accepted, a reused idempotency key with a different event is `ConflictError`, and the same fingerprint check applies to a repeat inside the batch. The operation pipeline calls it once for the operation's records when the sink has it and falls back to `append` otherwise. The shipped sinks write the batch as one multi-row insert (D1: chunks under its bound-parameter limit) and read back only the rows the insert skipped.
- `OutboxStore.getMany(keys)` returns what `get` returns for each key, in key order, with `null` where there is no record, in one read. Outbox table retention uses it to check a page of old rows at once; without it, retention reads the rows one at a time.
