-- Workflow signal identity is per instance (0.4.3, docs/spec/workflow.md, "Signals"). A signal id used to be the primary key of
-- workflow_signals, so the same id on another instance (or in another tenant) was dropped as a duplicate. The unique key is now
-- (instance_id, id): an instance id belongs to exactly one execution scope (workflows.id is the primary key), so the key also
-- separates tenants. Global deduplication is an explicit per-delivery option (`dedupe: "global"`); the store enforces it with a
-- lookup, for which workflow_signals_id_idx makes the id lookup an index probe.
-- Existing data needs no change: the old primary key made every id unique, so every (instance_id, id) pair is unique too. One ALTER
-- swaps the keys atomically. It rebuilds the table (a receipt table is small relative to the instance table; plan the window).
-- MySQL cannot guard DROP PRIMARY KEY, so the fixture bootstrap applies the ALTER only while workflow_signals_instance_signal_uq is missing.
-- Apply after 0008: the second statement records the migration in the schema version table.
ALTER TABLE workflow_signals DROP PRIMARY KEY, ADD UNIQUE KEY workflow_signals_instance_signal_uq (instance_id, id), ADD KEY workflow_signals_id_idx (id);
INSERT IGNORE INTO xonava_schema_version (migration_id) VALUES ('0009_workflow_signal_scope');
