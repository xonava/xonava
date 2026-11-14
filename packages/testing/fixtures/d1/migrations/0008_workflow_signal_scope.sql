-- Workflow signal identity is per instance (0.4.3, docs/spec/workflow.md, "Signals"). A signal id used to be the primary key of
-- framework_workflow_signals, so the same id on another instance (or in another tenant) was dropped as a duplicate. The unique key is now
-- (instance_id, id): an instance id belongs to exactly one execution scope (framework_workflows.id is the primary key), so the key also
-- separates tenants. Global deduplication is an explicit per-delivery option (`dedupe: "global"`); the store enforces it with a
-- lookup, for which framework_workflow_signals_id_idx makes the id lookup an index probe.
-- SQLite cannot drop a primary key, so the table is rebuilt. A published migration never destroys data, so the old table is renamed to
-- framework_workflow_signals_before_0008 and kept (its two named indexes are dropped to free their names; the rows stay); the new table is
-- filled from it, seq and consumption bookkeeping included. The old primary key made every id unique, so every (instance_id, id) pair is
-- unique too. Once you have checked the copy, `DROP TABLE framework_workflow_signals_before_0008` reclaims the space.
-- Apply once: the first statement fails when the legacy table already exists, which is how the fixture detects an applied migration.
-- One statement per line (D1 exec). Apply after 0007: the last statement records the migration in the schema version table.
ALTER TABLE framework_workflow_signals RENAME TO framework_workflow_signals_before_0008;
DROP INDEX IF EXISTS framework_workflow_signals_seq_uq;
DROP INDEX IF EXISTS framework_workflow_signals_pending_idx;
CREATE TABLE framework_workflow_signals (id TEXT NOT NULL, instance_id TEXT NOT NULL REFERENCES framework_workflows(id) ON DELETE CASCADE, name TEXT NOT NULL, payload TEXT NOT NULL, delivered_at_ms INTEGER NOT NULL, seq INTEGER, consumed_at_ms INTEGER, consumed_revision INTEGER);
INSERT INTO framework_workflow_signals (id, instance_id, name, payload, delivered_at_ms, seq, consumed_at_ms, consumed_revision) SELECT id, instance_id, name, payload, delivered_at_ms, seq, consumed_at_ms, consumed_revision FROM framework_workflow_signals_before_0008;
CREATE UNIQUE INDEX framework_workflow_signals_seq_uq ON framework_workflow_signals (seq);
CREATE UNIQUE INDEX framework_workflow_signals_instance_signal_uq ON framework_workflow_signals (instance_id, id);
CREATE INDEX framework_workflow_signals_id_idx ON framework_workflow_signals (id);
CREATE INDEX framework_workflow_signals_pending_idx ON framework_workflow_signals (instance_id, name, seq) WHERE consumed_at_ms IS NULL;
INSERT OR IGNORE INTO xonava_schema_version (migration_id, applied_at_ms) VALUES ('0008_workflow_signal_scope', CAST(unixepoch('subsec')*1000 AS INTEGER));
