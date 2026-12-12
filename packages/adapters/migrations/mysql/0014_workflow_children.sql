-- Child workflows (0.7.x, docs/spec/workflow.md, "Child workflows"). A workflow step can start child workflows in the same transaction as its own
-- transition: the child row records the parent that started it (`parent_id`), the key that step gave it (`child_key`, unique per parent), its depth
-- below a root instance (`depth`, 0 for every existing row) and, while its result has not been delivered to the parent, when it started waiting for
-- that delivery (`settle_pending_at`; NULL for a root instance and for a settled child). The identifier columns are byte exact like the rest of the table
-- (0006). Appending nullable columns and a defaulted column is an INSTANT change on MySQL 8.0.12 and later; the two keys build in place. Existing rows
-- are root instances and keep working unchanged; nothing reads the columns until a dispatcher opts in with `childWorkflows`. There is no foreign key from
-- parent_id to workflows(id): no framework path deletes an instance, and the signal prune only deletes receipts.
-- `has_children` is set by the commit that starts a parent's first child (under the parent's row lock) and lets the cancel cascade skip the locking scan
-- by `parent_id` for the instances that never had a child: that scan takes gap locks on the key, which deadlock concurrent commits and starts (root rows share the NULL region).
-- `root_id` names the root of a child's tree (NULL for a root instance); `tree_size` counts a root's descendants and is read and bumped under the root's row
-- lock, which makes the tree-size limit atomic without a gap-locking count.
-- MySQL cannot guard ADD COLUMN, so the fixture bootstrap applies this file only while workflows.parent_id is missing.
-- Apply after 0013: the last statement records the migration in the schema version table.
ALTER TABLE workflows ADD COLUMN parent_id VARCHAR(100) CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_bin NULL, ADD COLUMN child_key VARCHAR(64) CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_bin NULL, ADD COLUMN depth INT NOT NULL DEFAULT 0, ADD COLUMN settle_pending_at DATETIME(3) NULL, ADD COLUMN has_children TINYINT(1) NOT NULL DEFAULT 0, ADD COLUMN root_id VARCHAR(100) CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_bin NULL, ADD COLUMN tree_size INT NOT NULL DEFAULT 0, ADD UNIQUE KEY workflows_parent_key_uq (parent_id, child_key), ADD KEY workflows_settle_idx (settle_pending_at);
INSERT IGNORE INTO xonava_schema_version (migration_id) VALUES ('0014_workflow_children');
