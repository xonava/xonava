---
"@xonava/core": minor
"@xonava/adapters": minor
---

Fewer statements and round trips on the write and delivery paths. Results, errors, atomicity and rollback are unchanged; each saving below is measured by a statement-counting test.

- `OutboxSink.appendMany` (optional): the operation pipeline stages all of an operation's outbox records, audit entries with the durable guarantee included, in one call. The PostgreSQL, MySQL and D1 sinks implement it as one multi-row insert plus at most one read for the rows the insert skipped, with the fingerprint check of `append` applied to each. D1 splits a batch under its bound-parameter limit. N records cost 2 statements instead of N (PostgreSQL, D1) or 2N (MySQL).
- `deleteWhere` on PostgreSQL returns the keys of the deleted rows, not the rows. `deleteWhere` takes an opt-in `maxRows` on all three databases: a call deletes at most that many matches and `deletedCount` tells the caller whether to call again.
- Outbox table prune checks a page of delivery records with one read (`OutboxStore.getMany`, optional, implemented by the shipped stores) and resumes after the rows it already examined, so undelivered rows at the head no longer hide the deliverable rows behind them. The position is kept in memory per prune instance and starts over when a call reaches the end.
- PostgreSQL atomic delivery-record transitions lock the row and read the clock in one statement and insert the placeholder only for a new key: 4 statements instead of 6. MySQL locks before inserting the placeholder: 3 instead of 4. Required-history job transitions on PostgreSQL clear the claim token in the one update: 4 statements instead of 5. D1 `insert` uses `INSERT ... RETURNING`: 1 statement instead of 2.
- PostgreSQL workflow rows are decoded without a stringify and parse of their jsonb columns.
- Cursor list pages compute their four binding digests together and the route digest once per handler.
- Opt-in `lagProbeTtlMs` on `createPgReplicationLagPort` and `createMySqlReplicationLagPort` (default 0, a probe per read) shares one replica lag probe between bounded-stale reads. A reused reading keeps its age, so the proven lag is never below the real one.
- Opt-in `includeLimits.concurrency` (default 1, ceiling 8) reads sibling relations of one level together; the rows and budgets are the same.

Not in this release, and why: the row-value keyset predicate (the `EXPLAIN` evidence and what it needs are in the known limitations), reading request bodies after authentication (it changes the specified CSRF and body-check order), skipping the read-back after create and update, and the workflow, signal and schedule statement counts.
