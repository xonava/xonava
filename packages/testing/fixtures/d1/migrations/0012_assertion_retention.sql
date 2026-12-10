-- Guard row retention (docs/KNOWN-LIMITATIONS.md, "Upgrading to 0.6.1: guard row retention"). One statement per line (D1 exec).
-- Every D1 atomic batch that runs a conditional write (a mutation-assertion guard, expected_affected_rows = changes()) or an idempotency
-- commit (the ownership-fence assertion) inserts a row into idempotency_assertions, and no statement ever deleted one: the table grew with
-- every committed update, delete and idempotent commit. created_at_ms (epoch milliseconds) is when the guard was written, so the
-- assertion retention prune can delete the rows older than a window. Rows written before this migration are NULL, and the prune treats them as expired.
-- Nothing reads these rows: the ownership fence checks idempotency_receipts, and the batch checks its own guard in the same statement group.
-- SQLite cannot guard ADD COLUMN: apply the ALTER once (the fixture treats "duplicate column name" as already applied). Apply after 0011:
-- the last statement records the migration in the schema version table.
ALTER TABLE idempotency_assertions ADD COLUMN created_at_ms INTEGER;
INSERT OR IGNORE INTO xonava_schema_version (migration_id, applied_at_ms) VALUES ('0012_assertion_retention', CAST(unixepoch('subsec')*1000 AS INTEGER));
