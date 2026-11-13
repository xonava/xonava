---
"@xonava/core": patch
"@xonava/adapters": patch
---

Delivery record retention. The fenced outbox and inbox stores on PostgreSQL, MySQL and D1 implement the new `OutboxRetentionPort` and `InboxRetentionPort`: `outbox.prune({ publishedTtlMs, limit })` deletes published delivery records older than `publishedTtlMs`, and `inbox.prune({ processedTtlMs, limit })` deletes processed records older than `processedTtlMs`, which must be at least `MIN_INBOX_PROCESSED_TTL_MS` (seven days, the longest retry delay). Pending, claimed, retry-scheduled and dead-lettered records are never deleted; times use the database clock. `AtomicRecordBackend` gains an optional `prune`. The PostgreSQL and MySQL record backends now re-lock a row that disappears between the placeholder insert and the lock, and refuse to commit a transition whose update changed no row, so a transition can never silently act on a pruned record.
