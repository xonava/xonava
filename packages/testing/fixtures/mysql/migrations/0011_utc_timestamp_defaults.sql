-- Session-independent column defaults (0.5.0). Every framework time column is DATETIME(3) and holds a UTC instant (the adapter binds JS
-- instants as UTC and its SQL uses UTC_TIMESTAMP(3)). The earlier files defaulted six of them to CURRENT_TIMESTAMP(3), which MySQL
-- evaluates in the SESSION time zone: a row inserted without an explicit value from a session whose time_zone is not UTC got its
-- local time. These defaults are now (UTC_TIMESTAMP(3)), correct in any session.
-- Requires MySQL 8.0.13 or later (expression defaults). SET DEFAULT is a metadata-only change: no table rebuild, existing rows unchanged,
-- safe to re-run. Rows already inserted by a non-UTC session keep their values; correct them yourself if you have any.
-- Apply after 0010: the last statement records the migration in the schema version table.
ALTER TABLE idempotency ALTER COLUMN created_at SET DEFAULT (UTC_TIMESTAMP(3));
ALTER TABLE workflows ALTER COLUMN created_at SET DEFAULT (UTC_TIMESTAMP(3));
ALTER TABLE workflows ALTER COLUMN updated_at SET DEFAULT (UTC_TIMESTAMP(3));
ALTER TABLE workflow_signals ALTER COLUMN delivered_at SET DEFAULT (UTC_TIMESTAMP(3));
ALTER TABLE jobs ALTER COLUMN created_at SET DEFAULT (UTC_TIMESTAMP(3));
ALTER TABLE xonava_schema_version ALTER COLUMN applied_at SET DEFAULT (UTC_TIMESTAMP(3));
INSERT IGNORE INTO xonava_schema_version (migration_id) VALUES ('0011_utc_timestamp_defaults');
