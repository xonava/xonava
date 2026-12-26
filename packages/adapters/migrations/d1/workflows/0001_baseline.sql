-- Domain workflows. Workflow instances and the signals sent to them.
INSERT OR IGNORE INTO xonava_schema_version (migration_id, applied_at_ms) VALUES ('workflows', CAST(unixepoch('subsec')*1000 AS INTEGER));
CREATE TABLE IF NOT EXISTS framework_workflows (id TEXT PRIMARY KEY, workflow_type TEXT NOT NULL, workflow_version INTEGER NOT NULL, execution_scope TEXT NOT NULL, status TEXT NOT NULL, current_step TEXT NOT NULL, variables TEXT NOT NULL, step_attempt INTEGER NOT NULL DEFAULT 0, compensation_stack TEXT NOT NULL DEFAULT '[]', waiting_signal TEXT, wake_at_ms INTEGER, outcome TEXT, failure TEXT, revision INTEGER NOT NULL DEFAULT 0, lease_owner TEXT, claim_token TEXT, lease_expires_at_ms INTEGER, created_at_ms INTEGER NOT NULL, updated_at_ms INTEGER NOT NULL, resume_signal_id TEXT, authority TEXT, parent_id TEXT, child_key TEXT, depth INTEGER NOT NULL DEFAULT 0, settle_pending_at_ms INTEGER, root_id TEXT, trace_context TEXT);
CREATE INDEX IF NOT EXISTS framework_workflows_due_idx ON framework_workflows (status, wake_at_ms, lease_expires_at_ms, updated_at_ms);
CREATE UNIQUE INDEX IF NOT EXISTS framework_workflows_parent_key_uq ON framework_workflows (parent_id, child_key) WHERE parent_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS framework_workflows_root_idx ON framework_workflows (root_id) WHERE root_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS framework_workflows_settle_idx ON framework_workflows (settle_pending_at_ms) WHERE settle_pending_at_ms IS NOT NULL;
CREATE INDEX IF NOT EXISTS framework_workflows_status_id_idx ON framework_workflows (status, id);
CREATE INDEX IF NOT EXISTS framework_workflows_type_id_idx ON framework_workflows (workflow_type, id);
CREATE INDEX IF NOT EXISTS framework_workflows_status_updated_idx ON framework_workflows (status, updated_at_ms);
CREATE TABLE IF NOT EXISTS framework_workflow_signals (id TEXT NOT NULL, instance_id TEXT NOT NULL REFERENCES framework_workflows(id) ON DELETE CASCADE, name TEXT NOT NULL, payload TEXT NOT NULL, delivered_at_ms INTEGER NOT NULL, seq INTEGER, consumed_at_ms INTEGER, consumed_revision INTEGER, closed_at_ms INTEGER, closed_reason TEXT, PRIMARY KEY (instance_id, id));
CREATE UNIQUE INDEX IF NOT EXISTS framework_workflow_signals_seq_uq ON framework_workflow_signals (seq);
CREATE INDEX IF NOT EXISTS framework_workflow_signals_id_idx ON framework_workflow_signals (id);
CREATE INDEX IF NOT EXISTS framework_workflow_signals_pending_idx ON framework_workflow_signals (instance_id, name, seq) WHERE consumed_at_ms IS NULL AND closed_at_ms IS NULL;
CREATE INDEX IF NOT EXISTS framework_workflow_signals_closed_idx ON framework_workflow_signals (closed_at_ms) WHERE closed_at_ms IS NOT NULL;
CREATE INDEX IF NOT EXISTS framework_workflow_signals_consumed_idx ON framework_workflow_signals (consumed_at_ms) WHERE consumed_at_ms IS NOT NULL;
INSERT OR IGNORE INTO xonava_schema_version (migration_id, applied_at_ms) VALUES ('workflows/0001_baseline', CAST(unixepoch('subsec')*1000 AS INTEGER));
