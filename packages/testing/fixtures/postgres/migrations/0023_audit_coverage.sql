-- 0.12: audit coverage (docs/spec/audit-chain.md). Both parts are opt-in; all statements are IF NOT EXISTS, so the file is safe to re-run.
-- One row per audit chain: writers that link in their own transaction and the chainer take turns on it (`audit.link: "transaction"`).
CREATE TABLE IF NOT EXISTS framework_test.audit_chain_heads (scope text PRIMARY KEY, seq bigint NOT NULL, mac text NOT NULL);
-- Sealed outbox rows. Null on a row written without a sealer.
ALTER TABLE framework_test.outbox_events ADD COLUMN IF NOT EXISTS seal text, ADD COLUMN IF NOT EXISTS seal_kid text;
-- Apply after 0021: the last statement records the migration in the schema version table.
INSERT INTO framework_test.xonava_schema_version (migration_id) VALUES ('0023_audit_coverage') ON CONFLICT (migration_id) DO NOTHING;
