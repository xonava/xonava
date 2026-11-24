---
"@xonava/adapters": patch
"@xonava/testing": patch
---

MySQL outbox table retention now works on the shipped table. The MySQL `outbox` table had no `created_at`, which `createDrizzleMySqlOutboxTableRetention` ages rows by, so retention needed a table of your own. MySQL migration `0012_quarantine_and_retention.sql` adds `outbox.created_at` as `DATETIME(3) NOT NULL DEFAULT (UTC_TIMESTAMP(3))` (MySQL 8.0.13 or later, like `0011`): the outbox sink needs no change and new rows are stamped by the database. Existing rows are backfilled once with the earlier of their `occurred_at` and now, so a backlog becomes eligible as soon as its events are published; retention still deletes only rows whose event the delivery store reports published. The Drizzle schema export `xonavaOutbox` declares the column. Integration tests run the retention scenarios on the shipped MySQL `outbox` table and cover the migration (default, backfill, applied once). See "Upgrading to 0.4.5" in `docs/KNOWN-LIMITATIONS.md`.
