---
"@xonava/core": minor
"@xonava/adapters": minor
---

Dispatch loops cost less when idle and when busy, and nothing changes unless you opt in (the one default that moves is the authority-gap warning below).

The authority-gap warning ("jobs/instances waiting without execution authority") no longer runs a count on every tick. `dispatchDueJobs` and `dispatchWorkflows` check on a worker's first tick and then once per `authorityGapCheckIntervalMs` (default 5 minutes; `0` checks on every tick, as before). The stores' `countWithoutAuthority` is now a bounded probe that stops at 1000 rows, so any positive value means "some are waiting" and the cost no longer grows with the backlog or with finished workflows.

`DispatcherConfig.concurrency` (default 1) runs claimed jobs side by side, so a batch no longer waits on its slowest job while the other leases run down. `childWorkflows.settleLimit` and `settleConcurrency` batch child-workflow settlement (different parents settle together, one parent's children stay in order). `runDispatchLoop({ tick, pollIntervalMs, maxIdleIntervalMs, idleBackoffMultiplier, jitter, signal })` polls a dispatcher and lengthens the wait after each empty claim; the default keeps a flat interval.

Store changes, no API change: the PostgreSQL and D1 job claims skip the partition checks for jobs that have no partition key; the D1 job claim is one `UPDATE ... RETURNING` when the session offers it; the MySQL job claim reads the claimed rows back in one statement; the schedule claim on all three databases is a fixed three statements (candidates, one conditional update with a token per row, one read-back) instead of one per candidate, and PostgreSQL locks the rows with `FOR UPDATE SKIP LOCKED`.

Two indexes and indexed outbox and inbox discovery. Apply the new migration before 0.9 workers start (PostgreSQL `0014_dispatch_indexes.sql`, MySQL `0016_dispatch_indexes.sql`, D1 `0015_dispatch_indexes.sql`; the schema version check lists them): a partial `jobs_claim_idx (priority, run_at, id)` over the claimable jobs, so the job claim reads the open jobs in claim order instead of every finished one (MySQL has no partial index: a virtual `jobs.claimable` column leads the key and the claim tests `claimable = 1`; the D1 claim repeats the `status IN (...)` term so SQLite uses the partial index), and a partial due index on the inbox and outbox delivery records (on MySQL a virtual `atomic_records.record_next_attempt_at` column). `OutboxStore.listDue` and `InboxPort.listDue` (optional, additive; `ListDueDeliveriesArgs`, `MAX_DUE_DELIVERY_LIMIT`) return the due `pending` and `retry_scheduled` records oldest first from that index; the shipped pg, MySQL and D1 stores implement it. A relay claims what it found with `claim`.
