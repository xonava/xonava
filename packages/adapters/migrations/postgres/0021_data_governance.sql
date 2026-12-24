-- 0.11: data governance. Legal holds: every delete statement of the framework reads this table, so it must exist.
CREATE TABLE IF NOT EXISTS framework_test.governance_holds (id text PRIMARY KEY, tenant_id text NOT NULL, scope_id text NOT NULL, kind text NOT NULL CHECK (kind IN ('tenant','entity','resource','subject')), target_type text, target_id text, reason text NOT NULL, placed_by text NOT NULL, placed_at timestamptz NOT NULL, released_at timestamptz, released_by text, release_reason text);
CREATE INDEX IF NOT EXISTS governance_holds_active_idx ON framework_test.governance_holds (tenant_id, id) WHERE released_at IS NULL;
CREATE INDEX IF NOT EXISTS governance_holds_scope_idx ON framework_test.governance_holds (scope_id) WHERE released_at IS NULL;
-- One row. Placing a hold updates it; a delete under REPEATABLE READ or SERIALIZABLE locks it, so a snapshot older than a
-- committed hold fails with a serialization error instead of deleting.
CREATE TABLE IF NOT EXISTS framework_test.governance_gate (id integer PRIMARY KEY);
INSERT INTO framework_test.governance_gate (id) VALUES (1) ON CONFLICT (id) DO NOTHING;
CREATE TABLE IF NOT EXISTS framework_test.governance_requests (id text PRIMARY KEY, tenant_id text NOT NULL, kind text NOT NULL, subject_type text NOT NULL, subject_id text NOT NULL, state text NOT NULL, revision integer NOT NULL, reason text NOT NULL, requested_by text NOT NULL, progress text NOT NULL, created_at timestamptz NOT NULL, updated_at timestamptz NOT NULL, expires_at timestamptz);
CREATE INDEX IF NOT EXISTS governance_requests_subject_idx ON framework_test.governance_requests (tenant_id, subject_type, subject_id);
CREATE TABLE IF NOT EXISTS framework_test.governance_subject_keys (tenant_id text NOT NULL, subject_type text NOT NULL, subject_id text NOT NULL, wrapped_by text, wrapped text, PRIMARY KEY (tenant_id, subject_type, subject_id));
-- Apply after 0017: the last statement records the migration in the schema version table.
INSERT INTO framework_test.xonava_schema_version (migration_id) VALUES ('0021_data_governance') ON CONFLICT (migration_id) DO NOTHING;
