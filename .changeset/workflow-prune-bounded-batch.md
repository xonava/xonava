---
"@xonava/adapters": minor
---

The workflow-instance prune reads about one batch, not the backlog. On PostgreSQL the cutoff is compared with `now()` instead of the volatile `clock_timestamp()`, which no index condition can use, so the `(status, updated_at)` index serves it (the instants differ by at most the statement's own duration). On PostgreSQL and D1 each finished status is read in `(status, updated_at)` order with its own `LIMIT`, and the oldest `limit` of those are pruned, instead of sorting every prunable instance across the four statuses before the `LIMIT` (on D1, which bills by rows read, a batch of 50 used to read the whole prunable backlog twice). On PostgreSQL the picked rows are locked by primary key after the limit, so a row another worker holds shrinks the batch instead of being replaced by the next one. The parent check no longer carries a redundant `parent_id IS NULL OR`, which made PostgreSQL hash every unfinished instance. No setting, migration or API change.
