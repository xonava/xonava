-- Tamper-evident audit records (0.10, docs/spec/audit-chain.md). One statement per line (D1 exec). Opt-in: every new column is nullable and stays null on a record written without protection,
-- so existing rows are reported as unprotected, never as tampered. SQLite cannot guard ADD COLUMN: apply this file once (the schema version table records it).
-- `seal`, `seal_kid`, `field_digests` (per field: digest and its own salt) are written with the record, in the same atomic batch. `erased` holds the erasure receipt of 0.11.
-- `chain_*` are written later by the chainer, one UPDATE per record, only while `chain_seq` is null; (chain_scope, chain_seq) is unique, so two chainers cannot both take a number.
ALTER TABLE audit_records ADD COLUMN seal TEXT;
ALTER TABLE audit_records ADD COLUMN seal_kid TEXT;
ALTER TABLE audit_records ADD COLUMN field_digests TEXT;
ALTER TABLE audit_records ADD COLUMN erased TEXT;
ALTER TABLE audit_records ADD COLUMN chain_scope TEXT;
ALTER TABLE audit_records ADD COLUMN chain_seq INTEGER;
ALTER TABLE audit_records ADD COLUMN chain_prev TEXT;
ALTER TABLE audit_records ADD COLUMN chain_mac TEXT;
ALTER TABLE audit_records ADD COLUMN chain_kid TEXT;
CREATE UNIQUE INDEX IF NOT EXISTS audit_records_chain_uq ON audit_records (chain_scope, chain_seq);
CREATE INDEX IF NOT EXISTS audit_records_pending_idx ON audit_records (created_at, id) WHERE seal IS NOT NULL AND chain_seq IS NULL;
-- A prune of a chain prefix records a keyed marker here, in the same batch as the delete, so the verifier can tell a prune from a deletion.
CREATE TABLE IF NOT EXISTS audit_chain_markers (scope TEXT NOT NULL, through_seq INTEGER NOT NULL, through_mac TEXT NOT NULL, at_ms INTEGER NOT NULL, kid TEXT NOT NULL, mac TEXT NOT NULL, CONSTRAINT audit_chain_markers_pkey PRIMARY KEY (scope, through_seq));
-- Apply after 0015: the last statement records the migration in the schema version table.
INSERT OR IGNORE INTO xonava_schema_version (migration_id, applied_at_ms) VALUES ('0016_audit_chain', CAST(unixepoch('subsec')*1000 AS INTEGER));
