-- Domain leases. Leases: one holder at a time for a named resource.
INSERT OR IGNORE INTO xonava_schema_version (migration_id, applied_at_ms) VALUES ('leases', CAST(unixepoch('subsec')*1000 AS INTEGER));
CREATE TABLE IF NOT EXISTS framework_lease_records (resource_key TEXT PRIMARY KEY, lease TEXT NULL, revision INTEGER NOT NULL DEFAULT 0);
INSERT OR IGNORE INTO xonava_schema_version (migration_id, applied_at_ms) VALUES ('leases/0001_baseline', CAST(unixepoch('subsec')*1000 AS INTEGER));
