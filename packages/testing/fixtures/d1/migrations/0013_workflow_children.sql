-- Child workflows (0.7.x, docs/spec/workflow.md, "Child workflows"). One statement per line (D1 exec).
-- A workflow step can start child workflows in the same atomic batch as its own transition: the child row records the parent that started it
-- (`parent_id`), the key that step gave it (`child_key`, unique per parent), its depth below a root instance (`depth`, 0 for every existing row) and,
-- while its result has not been delivered to the parent, when it started waiting for that delivery (`settle_pending_at_ms`, epoch milliseconds; NULL for
-- a root instance and for a settled child). Existing rows are root instances and keep working unchanged; nothing reads the columns until a dispatcher
-- opts in with `childWorkflows`. There is no foreign key from parent_id to framework_workflows(id): no framework path deletes an instance, and the signal
-- prune only deletes receipts. SQLite cannot guard ADD COLUMN: apply each ALTER once (the fixture treats "duplicate column name" as already applied).
-- Apply after 0012: the last statement records the migration in the schema version table.
-- `root_id` names the root of a child's tree (NULL for a root instance); the tree-size limit counts the rows that name a root, inside the commit's batch.
ALTER TABLE framework_workflows ADD COLUMN parent_id TEXT;
ALTER TABLE framework_workflows ADD COLUMN child_key TEXT;
ALTER TABLE framework_workflows ADD COLUMN depth INTEGER NOT NULL DEFAULT 0;
ALTER TABLE framework_workflows ADD COLUMN settle_pending_at_ms INTEGER;
ALTER TABLE framework_workflows ADD COLUMN root_id TEXT;
CREATE UNIQUE INDEX IF NOT EXISTS framework_workflows_parent_key_uq ON framework_workflows (parent_id, child_key) WHERE parent_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS framework_workflows_root_idx ON framework_workflows (root_id) WHERE root_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS framework_workflows_settle_idx ON framework_workflows (settle_pending_at_ms) WHERE settle_pending_at_ms IS NOT NULL;
INSERT OR IGNORE INTO xonava_schema_version (migration_id, applied_at_ms) VALUES ('0013_workflow_children', CAST(unixepoch('subsec')*1000 AS INTEGER));
