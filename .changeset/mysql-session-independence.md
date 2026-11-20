---
"@xonava/adapters": minor
"@xonava/testing": patch
---

MySQL correctness no longer depends on the session `time_zone`. The adapter's SQL used `CURRENT_TIMESTAMP(3)` against `DATETIME(3)` columns that hold UTC, so in a non-UTC session lease expiry, job claims, schedule due checks, idempotency expiry and retention cutoffs were shifted by the zone offset. It now uses `UTC_TIMESTAMP(3)` everywhere and reads the database clock as UTC epoch milliseconds. New migration `0011_utc_timestamp_defaults.sql` changes the six `DATETIME(3)` column defaults to `(UTC_TIMESTAMP(3))` (needs MySQL 8.0.13 or later); apply it after `0010`, and `MYSQL_FRAMEWORK_MIGRATIONS` and the schema version check now expect it. Rows that a non-UTC session already inserted through a default keep their values.

Predicates on MySQL `TIMESTAMP` columns bind instants as `FROM_UNIXTIME(epoch)`, exact in any session zone (they were shifted by the zone offset). A repository created with `mysqlBinaryCollation: true` now verifies the column collations once before its first predicate query and fails closed with `ConfigurationError` when a mapped character column is not NO PAD binary; `assertMySqlBinaryCollation` takes an optional `database`. `assertMySqlUtcSession` is deprecated and removed in 0.5.0. The docs no longer claim the session is verified at startup.
