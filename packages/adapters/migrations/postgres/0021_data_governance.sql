-- 0.11: data governance. Legal holds: every delete statement of the framework reads this table, so it must exist.
CREATE TABLE IF NOT EXISTS framework_test.governance_holds (id text PRIMARY KEY, tenant_id text NOT NULL, scope_id text NOT NULL, kind text NOT NULL CHECK (kind IN ('tenant','entity','resource','subject')), target_type text, target_id text, reason text NOT NULL, placed_by text NOT NULL, placed_at timestamptz NOT NULL, released_at timestamptz, released_by text, release_reason text);
CREATE INDEX IF NOT EXISTS governance_holds_active_idx ON framework_test.governance_holds (tenant_id, id) WHERE released_at IS NULL;
CREATE INDEX IF NOT EXISTS governance_holds_scope_idx ON framework_test.governance_holds (scope_id) WHERE released_at IS NULL;
-- Apply after 0017: the last statement records the migration in the schema version table.
INSERT INTO framework_test.xonava_schema_version (migration_id) VALUES ('0021_data_governance') ON CONFLICT (migration_id) DO NOTHING;
