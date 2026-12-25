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
| Webhook endpoints and deliveries (pruning, `deleteDeliveries`, `deleteEndpoint`) | their tenant has any active hold |
| Service accounts and API keys (`pruneKeys` skips them) | their tenant has any active hold |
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

## Webhooks and machine identity

`assertDeletable` refuses an endpoint deletion with `LegalHoldError`, and every delete statement carries the hold condition.
The scrub replaces the body of a delivery that names the subject with `[erased]` and raises its generation; a pending one
becomes `skipped`, so it is never sent, and a replay of an erased delivery is refused. It also blanks `owner` and
`createdBy` of service accounts and `createdBy` and `revokedBy` of API keys that name the subject. A send already in
progress cannot be recalled.

## Notifications

The scrub deletes the [notifications](notifications.md) sent to a term, about one of the resources, or holding a term in the payload
or as the `dedupeKey`, and the preferences of the terms. A delivery event that is still waiting then finds nothing and sends
nothing.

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

## Erasure, exports and the framework tables

`scrubber` is required: `null` states that the framework's own tables are left as they are, and the report then says
`frameworkScrubbed: false`. Before completing, an erasure removes the export objects of every export request of the subject
(recorded parts, the next part and the manifest) and needs `objects` when there is one. A finished export keeps its request
without files; an unfinished one becomes `failed`. An export step refuses once any erasure request for the subject exists, and
removes what it wrote if one appeared while it was writing. A process that dies between writing that object and removing it
can leave it behind.
