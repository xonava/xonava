-- Domain cache. Tag generations: the shared counters that retire cached answers.
INSERT OR IGNORE INTO xonava_schema_version (migration_id, applied_at_ms) VALUES ('cache', CAST(unixepoch('subsec')*1000 AS INTEGER));
CREATE TABLE IF NOT EXISTS tag_generations (tag TEXT PRIMARY KEY, generation INTEGER NOT NULL);
INSERT OR IGNORE INTO xonava_schema_version (migration_id, applied_at_ms) VALUES ('cache/0001_baseline', CAST(unixepoch('subsec')*1000 AS INTEGER));
