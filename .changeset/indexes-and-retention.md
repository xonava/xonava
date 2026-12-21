---
"@xonava/core": minor
"@xonava/adapters": minor
"@xonava/testing": minor
---

Indexes and retention. **Breaking: apply the new migrations before the new version starts** (PostgreSQL `0013_indexes_and_retention.sql`, MySQL `0015_indexes_and_retention.sql`, D1 `0014_indexes_and_retention.sql`; the schema version check lists them).

- **Indexes** for `job_executions (job_id)`, audit `created_at`, idempotency receipts by expiry and finalizer state, jobs by terminal time, outbox by state and time, delivery records by state and time (expression indexes on PostgreSQL and D1, virtual generated columns on MySQL), the MySQL workflow due poll, admin lists for jobs and workflows, the D1 guard rows by `created_at_ms`, temporal snapshots by time and sequence rows by name and period.
- **Job prune** runs the `job_executions` orphan sweep only after a batch that deleted jobs.
- **Delivery prune** now uses the new state and time indexes (the same rows are selected).
- **Text cursor sorts**: `pgCursorSortIndexSql` and `mysqlCursorSortIndexSql` generate the `COLLATE "C"` and `CONVERT ... COLLATE` expression indexes from an entity's declared unique sort fields; they fail closed on an unknown field.
- **New runner prunes** with `olderThan` and batch settings like the existing ones: `workflowInstanceRetentionPrune` (finished instances and their signals, leaves first, at least 24 hours), `temporalRetentionPrune` (revisions and snapshots older than the newest snapshot before the cutoff; heads and resources without an old snapshot are kept) and `sequenceRetentionPrune` (periods before the cutoff, at least two periods kept, never for a `never` reset). Stores implement `WorkflowInstanceRetentionPort`, `TemporalRetentionPort` and `SequenceRetentionPort`.
- **MySQL workflow claim** retries a deadlock (the new due-poll keys change lock order between concurrent claims); the claim transaction rolls back whole, so a retry is safe.
