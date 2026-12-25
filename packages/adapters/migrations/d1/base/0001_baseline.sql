-- Domain base. The table that records which domains and migrations this database holds. Always applied first.
CREATE TABLE IF NOT EXISTS xonava_schema_version (migration_id TEXT PRIMARY KEY NOT NULL, applied_at_ms INTEGER NOT NULL);
INSERT OR IGNORE INTO xonava_schema_version (migration_id, applied_at_ms) VALUES ('base', CAST(unixepoch('subsec')*1000 AS INTEGER));
INSERT OR IGNORE INTO xonava_schema_version (migration_id, applied_at_ms) VALUES ('base/0001_baseline', CAST(unixepoch('subsec')*1000 AS INTEGER));
