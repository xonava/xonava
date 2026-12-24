-- 0.12: audit coverage (docs/spec/audit-chain.md). Opt-in. D1 needs no chain head table: a batch carries the link.
-- Sealed outbox rows. Null on a row written without a sealer. SQLite cannot guard ADD COLUMN: apply this file once.
ALTER TABLE outbox_events ADD COLUMN seal TEXT;
ALTER TABLE outbox_events ADD COLUMN seal_kid TEXT;
-- Apply after 0022: the last statement records the migration in the schema version table.
INSERT OR IGNORE INTO xonava_schema_version (migration_id, applied_at_ms) VALUES ('0024_audit_coverage', CAST(unixepoch('subsec')*1000 AS INTEGER));
