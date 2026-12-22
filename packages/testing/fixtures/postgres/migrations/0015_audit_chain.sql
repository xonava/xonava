-- Tamper-evident audit records (0.10, docs/spec/audit-chain.md). Opt-in: every new column is nullable and stays null on a record written without protection,
-- so existing rows are reported as unprotected, never as tampered. All statements are IF NOT EXISTS, so the file is safe to re-run.
-- `seal`, `seal_kid`, `field_digests` (per field: digest and its own salt) are written with the record, in the business transaction. `erased` holds the erasure receipt of 0.11.
-- `chain_*` are written later by the chainer, one UPDATE per record, only while `chain_seq` is null; (chain_scope, chain_seq) is unique, so two chainers cannot both take a number.
ALTER TABLE framework_test.audit_records ADD COLUMN IF NOT EXISTS seal text, ADD COLUMN IF NOT EXISTS seal_kid text, ADD COLUMN IF NOT EXISTS field_digests text, ADD COLUMN IF NOT EXISTS erased text, ADD COLUMN IF NOT EXISTS chain_scope text, ADD COLUMN IF NOT EXISTS chain_seq bigint, ADD COLUMN IF NOT EXISTS chain_prev text, ADD COLUMN IF NOT EXISTS chain_mac text, ADD COLUMN IF NOT EXISTS chain_kid text;
CREATE UNIQUE INDEX IF NOT EXISTS audit_records_chain_uq ON framework_test.audit_records (chain_scope, chain_seq);
-- The chainer reads the sealed records that are not linked yet, oldest first; the index holds only those.
CREATE INDEX IF NOT EXISTS audit_records_pending_idx ON framework_test.audit_records (created_at, id) WHERE seal IS NOT NULL AND chain_seq IS NULL;
-- A prune of a chain prefix records a keyed marker here, in the same transaction as the delete, so the verifier can tell a prune from a deletion.
CREATE TABLE IF NOT EXISTS framework_test.audit_chain_markers (scope text NOT NULL, through_seq bigint NOT NULL, through_mac text NOT NULL, at_ms bigint NOT NULL, kid text NOT NULL, mac text NOT NULL, CONSTRAINT audit_chain_markers_pkey PRIMARY KEY (scope, through_seq));
-- Apply after 0014: the last statement records the migration in the schema version table.
INSERT INTO framework_test.xonava_schema_version (migration_id) VALUES ('0015_audit_chain') ON CONFLICT (migration_id) DO NOTHING;
