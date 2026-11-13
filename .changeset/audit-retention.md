---
"@xonava/core": patch
"@xonava/adapters": patch
---

Audit retention. New `AuditRetentionPort` and `validateAuditPrune` in `@xonava/core/events`, and `createDrizzlePgAuditRetention`, `createDrizzleMySqlAuditRetention` and `createDrizzleD1AuditRetention` over the table an audit sink writes to. `prune({ olderThanMs, limit })` deletes up to `limit` rows whose `createdAt` is older than `olderThanMs` by the database clock. The store checks at creation that the table has an `id` column and a supported `createdAt` column (a timestamp on PostgreSQL, a datetime or timestamp on MySQL, ISO text, epoch milliseconds or a drizzle integer timestamp on D1). Nothing is deleted unless you call `prune`.
