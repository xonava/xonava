---
"@xonava/core": patch
"@xonava/adapters": patch
---

Outbox table retention. New `OutboxTableRetentionPort` and `validateOutboxTablePrune` in `@xonava/core/events`, and `createDrizzlePgOutboxTableRetention`, `createDrizzleMySqlOutboxTableRetention` and `createDrizzleD1OutboxTableRetention` for the transactional outbox table an outbox sink writes to. `prune({ olderThanMs, limit })` examines rows older than `olderThanMs` by the database clock, oldest first, and deletes a row only when the fenced outbox delivery store reports its message as `published`, so no undelivered event is lost; it returns `{ deleted, undelivered }`. The delivery key defaults to the row's `id` and `idempotencyScope`, and a `deliveryKey` option covers other tables.
