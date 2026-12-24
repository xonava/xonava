# Data governance

Guide: [data governance](../guides/data-governance.md). Code: `packages/core/src/governance`.

## Legal holds

A hold is `(tenant, target, reason, actor)`; releasing marks it and keeps the row. The delete statement itself carries
`NOT EXISTS (active hold that covers the row)`. A missing holds table makes the statement fail: nothing is deleted when holds
cannot be read.

Ordering against a delete already running:

- PostgreSQL: the delete reads the holds table (ACCESS SHARE until commit); placing takes ACCESS EXCLUSIVE, so it returns only
  after earlier deletes committed.
- MySQL: the delete locks the one row of `governance_gate` FOR SHARE; placing locks it FOR UPDATE.
- D1: one writer, so the statement and the placement are ordered.

Writes a delete guard does not cover (anonymizing updates, the erasure scrub) run inside `LegalHoldStore.shield`, which holds
the same lock in its own transaction. D1 has no such transaction.

Coverage:

| Deletes | Kept while |
|---|---|
| Governed entities (repository `delete`, `deleteWhere`, semantic batch, D1 atomic batch) | a hold covers the row |
| Audit, outbox, idempotency, job, job progress, workflow, signal, temporal, sequence rows and approval proposals | their tenant has any active hold |
| Inbox, outbox delivery and atomic records, and rows that name no tenant | any tenant has an active hold |

`packages/adapters/src/__tests__/deletionPaths.test.ts` lists every delete statement of the adapters; a new one fails it until
it is listed as guarded or exempt with a reason.

## Requests

`governance_requests` rows move `requested → running → completed | blocked | failed` by compare-and-set on `revision`.
Erasure repeats a step after a crash: rows are read by keyset in primary key order, the scrub runs before and after the row
actions, and every action is idempotent. The subject's key is destroyed last.

## Subject keys

`governance_subject_keys` holds one AES-256 key per subject, sealed by the tenant's field key, with the subject as additional
data. Destruction clears the wrapped key and keeps the row, so no new key is made. Values read `ERASED` afterwards.

## Audit erasure

The scrub blanks `oldValue`, `newValue`, `metadata`, `reason` and matching actor or resource ids, removes their digest salts
and writes an erasure receipt ([audit chain](audit-chain.md)). Sealed records need the audit keyring; without it the request
fails.

## Management

Each management method is a composed operation with the fixed key `xonava.governance.<action>`. It takes a `RequestContext`:
the tenant is its tenant scope (any other scope is refused) and the actor is its identity, never input. `authorize` is
required and only `true` admits. Writes are semantic atomic-batch commands with `auditGuarantee: "atomic"`, so a hold, release
or request and its audit record commit together. A batch that inserts a hold first takes the placement lock of its database.
`LegalHoldStore.place` and `release` are the storage port; they check no permission and write no audit record.

## Snapshots older than a hold (PostgreSQL)

A `REPEATABLE READ` or `SERIALIZABLE` transaction whose snapshot predates a committed hold does not see it. Placement updates
the one row of `governance_gate`, and every guarded delete locks that row when `transaction_isolation` is not
`read committed`, so such a transaction fails with a serialization error (retryable) and deletes nothing. It fails that way
even for rows the hold does not cover. `READ COMMITTED` evaluates no lock. The database role that deletes needs `UPDATE` on
`governance_gate` to lock it.
