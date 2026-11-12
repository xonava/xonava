# Idempotency

An idempotency namespace binds canonical execution scope, operation key, principal semantics and retention policy. The request fingerprint includes the versioned canonicalization and digest identifiers.

Acquire produces one of acquired, in-progress, replay, or conflict. Matching completed requests replay the durable response; the same key with a different fingerprint conflicts. Receipt, mutation, audit, outbox and required cache-generation effects commit atomically where that guarantee is claimed. Finalization is claim-fenced and restart-safe.

## Lost ownership

Every operation that is fenced by the reservation token or by the finalizer claim token (`renew`, the commit fence `markCommittedInTransaction`, `complete`, `ackClaimedInvalidation`, `completeClaimedInvalidation`) MUST fail with `ConflictError` (`CONFLICT`) when the caller no longer owns the reservation or claim: the token is stale, the lease was taken over, or the claim expired. The error class is identical on every provider; a plain `Error` MUST NOT be used. `STALE_CLAIM` is reserved for outbox/inbox delivery claims and is not used by the idempotency store.

## Retention

A store MAY delete expired reservations. When it does, one prune call deletes at most its limit of rows, measured against the database clock, and only these:

- **Completed reservations** whose completion is older than the completed retention. A request repeated after its reservation is pruned runs again instead of replaying; the completed retention is therefore the deduplication window.
- **In-progress reservations** whose last acquire or renew is older than the abandoned retention. The abandoned retention MUST be at least the longest reservation lease a store accepts, so a live reservation is never pruned.

Business-committed reservations (their finalization may still be pending) and poisoned reservations MUST NOT be pruned. A reservation that is renewed, taken over or completed while a prune runs MUST be kept, and concurrent prune calls MUST be safe. An acquire that finds its conflicting reservation gone, because it was abandoned or pruned between the conflict and the read, MUST retry as a fresh acquire rather than fail.
