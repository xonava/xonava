-- Domain sequences. Gapless numbering, for example of invoices.
INSERT OR IGNORE INTO xonava_schema_version (migration_id, applied_at_ms) VALUES ('sequences', CAST(unixepoch('subsec')*1000 AS INTEGER));
CREATE TABLE IF NOT EXISTS framework_sequences (scope_id TEXT NOT NULL, name TEXT NOT NULL, period TEXT NOT NULL, value INTEGER NOT NULL CHECK (value > 0), PRIMARY KEY (scope_id, name, period));
CREATE INDEX IF NOT EXISTS framework_sequences_name_period_idx ON framework_sequences (name, period);
INSERT OR IGNORE INTO xonava_schema_version (migration_id, applied_at_ms) VALUES ('sequences/0001_baseline', CAST(unixepoch('subsec')*1000 AS INTEGER));
