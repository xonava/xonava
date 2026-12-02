# Idempotency

An idempotency namespace binds canonical execution scope, operation key, principal semantics and retention policy. The request fingerprint includes the versioned canonicalization and digest identifiers.

Acquire produces one of acquired, in-progress, replay, or conflict. Matching completed requests replay the durable response; the same key with a different fingerprint conflicts. Receipt, mutation, audit, outbox and required cache-generation effects commit atomically where that guarantee is claimed. Finalization is claim-fenced and restart-safe.

## Key policy

Where the key of a mutation comes from is the operation's own `idempotency` policy ([operations](../operations.md#idempotency-policy-normative)): `required` (the client supplies it), `derived` (the framework derives it from the validated input with the declared function) or `forbidden` (no key, no receipt). A derived key is not a separate path: it is acquired, fingerprinted, committed and replayed under the same scope as a client key, so a derived operation and a `required` operation given the same key store identical scopes and fingerprints. A derived key MUST be a non-empty string without surrounding whitespace of at most 255 characters. A transport MUST refuse a client key on a `derived` or `forbidden` operation; an operation run outside a transport (nested or from a job) is not subject to the policy.

## Scope encoding

Every idempotency scope, whatever stores it, is rooted in the execution scope id of the request or job that owns it: `fscope:v1:<base64url canonical JSON>`, optionally followed by `:` and a suffix (`<scopeId>:<moduleKey>:<action>:principal:<identity>` for HTTP writes). There is no other encoding: the `tenant:<len>:<id>` form of earlier releases is not recognised, and a job's `idempotency_scope` is the execution scope id of its job scope (a platform or system key included).

A tenant-scoped idempotency port (and a tenant-scoped atomic batch) accepts a scope only when it equals the tenant's execution scope id or starts with that id followed by `:`. The check is an exact prefix comparison against the encoded id, not a parse, so another tenant's id, an id that merely shares leading characters (no `:` boundary) and the removed `tenant:` forms are all refused with `TenantScopeViolationError`. Tenant-owned cache tags use the same root: `<scopeId>:<tag>`.

## Lost ownership

Every operation that is fenced by the reservation token or by the finalizer claim token (these two tokens are bound to the request fingerprint and are not `FencingToken`s; see docs/spec/execution.md, "Fencing") (`renew`, the commit fence `markCommittedInTransaction`, `complete`, `ackClaimedInvalidation`, `completeClaimedInvalidation`) MUST fail with `ConflictError` (`CONFLICT`) when the caller no longer owns the reservation or claim: the token is stale, the lease was taken over, or the claim expired. The error class is identical on every provider; a plain `Error` MUST NOT be used. `STALE_CLAIM` is reserved for outbox/inbox delivery claims and is not used by the idempotency store.

## Retention

A store MAY delete expired reservations. When it does, one prune call deletes at most its limit of rows, measured against the database clock, and only these:

- **Completed reservations** whose completion is older than the completed retention. A request repeated after its reservation is pruned runs again instead of replaying; the completed retention is therefore the deduplication window.
- **In-progress reservations** whose last acquire or renew is older than the abandoned retention. The abandoned retention MUST be at least the longest reservation lease a store accepts, so a live reservation is never pruned.

Business-committed reservations (their finalization may still be pending) and poisoned reservations MUST NOT be pruned. A reservation that is renewed, taken over or completed while a prune runs MUST be kept, and concurrent prune calls MUST be safe. An acquire that finds its conflicting reservation gone, because it was abandoned or pruned between the conflict and the read, MUST retry as a fresh acquire rather than fail.
