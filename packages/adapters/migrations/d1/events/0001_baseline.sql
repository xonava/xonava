-- Domain events. The transactional outbox, its delivery records and the inbox of consumers.
INSERT OR IGNORE INTO xonava_schema_version (migration_id, applied_at_ms) VALUES ('events', CAST(unixepoch('subsec')*1000 AS INTEGER));
CREATE TABLE IF NOT EXISTS framework_inbox_records (record_key TEXT PRIMARY KEY, record TEXT NOT NULL, revision INTEGER NOT NULL DEFAULT 0);
CREATE INDEX IF NOT EXISTS framework_inbox_records_processed_idx ON framework_inbox_records (json_extract(record, '$.state'), json_extract(record, '$.processedAt'));
CREATE INDEX IF NOT EXISTS framework_inbox_records_due_idx ON framework_inbox_records (COALESCE(json_extract(record, '$.nextAttemptAt'), ''), record_key) WHERE json_extract(record, '$.state') IN ('pending', 'retry_scheduled');
CREATE TABLE IF NOT EXISTS framework_outbox_delivery_records (record_key TEXT PRIMARY KEY, record TEXT NOT NULL, revision INTEGER NOT NULL DEFAULT 0);
CREATE INDEX IF NOT EXISTS framework_outbox_delivery_records_published_idx ON framework_outbox_delivery_records (json_extract(record, '$.state'), json_extract(record, '$.publishedAt'));
CREATE INDEX IF NOT EXISTS framework_outbox_delivery_records_due_idx ON framework_outbox_delivery_records (COALESCE(json_extract(record, '$.nextAttemptAt'), ''), record_key) WHERE json_extract(record, '$.state') IN ('pending', 'retry_scheduled');
CREATE TABLE IF NOT EXISTS outbox_events (id TEXT PRIMARY KEY, tenant_id TEXT, idempotency_scope TEXT NOT NULL, idempotency_key TEXT NOT NULL, event_fingerprint TEXT NOT NULL, event_type TEXT NOT NULL, event_version INTEGER NOT NULL, aggregate_type TEXT NOT NULL, aggregate_id TEXT NOT NULL, payload TEXT NOT NULL, provenance TEXT, occurred_at INTEGER NOT NULL, created_at INTEGER NOT NULL DEFAULT (CAST(unixepoch('subsec')*1000 AS INTEGER)), seal TEXT, seal_kid TEXT);
CREATE UNIQUE INDEX IF NOT EXISTS outbox_events_scope_key_uq ON outbox_events (idempotency_scope, idempotency_key);
CREATE INDEX IF NOT EXISTS outbox_events_created_idx ON outbox_events (created_at, id);
INSERT OR IGNORE INTO xonava_schema_version (migration_id, applied_at_ms) VALUES ('events/0001_baseline', CAST(unixepoch('subsec')*1000 AS INTEGER));
