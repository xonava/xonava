---
"@xonava/core": minor
"@xonava/adapters": minor
---

Dispatch loops cost less when idle and when busy, and nothing changes unless you opt in (the one default that moves is the authority-gap warning below).

The authority-gap warning ("jobs/instances waiting without execution authority") no longer runs a count on every tick. `dispatchDueJobs` and `dispatchWorkflows` check on a worker's first tick and then once per `authorityGapCheckIntervalMs` (default 5 minutes; `0` checks on every tick, as before). The stores' `countWithoutAuthority` is now a bounded probe that stops at 1000 rows, so any positive value means "some are waiting" and the cost no longer grows with the backlog or with finished workflows.

`DispatcherConfig.concurrency` (default 1) runs claimed jobs side by side, so a batch no longer waits on its slowest job while the other leases run down. `childWorkflows.settleLimit` and `settleConcurrency` batch child-workflow settlement (different parents settle together, one parent's children stay in order). `runDispatchLoop({ tick, pollIntervalMs, maxIdleIntervalMs, idleBackoffMultiplier, jitter, signal })` polls a dispatcher and lengthens the wait after each empty claim; the default keeps a flat interval.

Store changes, no API change: the PostgreSQL and D1 job claims skip the partition checks for jobs that have no partition key; the D1 job claim is one `UPDATE ... RETURNING` when the session offers it; the MySQL job claim reads the claimed rows back in one statement; the schedule claim on all three databases is a fixed three statements (candidates, one conditional update with a token per row, one read-back) instead of one per candidate, and PostgreSQL locks the rows with `FOR UPDATE SKIP LOCKED`.

Not in this release: the index that lets the job claim stop after `limit` rows and the delivery-record columns behind indexed outbox and inbox discovery (see the 0.9 plan).
