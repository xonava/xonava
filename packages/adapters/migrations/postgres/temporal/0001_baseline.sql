-- Domain temporal. The history of records: revisions and snapshots.
INSERT INTO framework_test.xonava_schema_version (migration_id) VALUES ('temporal') ON CONFLICT (migration_id) DO NOTHING;
CREATE TABLE IF NOT EXISTS framework_test.temporal_heads (
  scope_id text NOT NULL,
  entity_type text NOT NULL,
  entity_id text NOT NULL,
  revision bigint NOT NULL,
  occurred_at timestamp with time zone NOT NULL,
  kind text NOT NULL,
  CONSTRAINT temporal_heads_check CHECK (((revision > 1) OR (kind = 'created'::text))),
  CONSTRAINT temporal_heads_kind_check CHECK ((kind = ANY (ARRAY['created'::text, 'updated'::text, 'deleted'::text, 'restored'::text]))),
  CONSTRAINT temporal_heads_revision_check CHECK ((revision > 0)),
  CONSTRAINT temporal_heads_pkey PRIMARY KEY (scope_id, entity_type, entity_id)
);
CREATE TABLE IF NOT EXISTS framework_test.temporal_revisions (
  scope_id text NOT NULL,
  entity_type text NOT NULL,
  entity_id text NOT NULL,
  revision bigint NOT NULL,
  occurred_at timestamp with time zone NOT NULL,
  kind text NOT NULL,
  state jsonb,
  entity_version bigint,
  event_id text,
  audit_id text,
  CONSTRAINT temporal_revisions_check CHECK ((((kind = 'deleted'::text) AND (state IS NULL)) OR ((kind <> 'deleted'::text) AND (state IS NOT NULL)))),
  CONSTRAINT temporal_revisions_kind_check CHECK ((kind = ANY (ARRAY['created'::text, 'updated'::text, 'deleted'::text, 'restored'::text]))),
  CONSTRAINT temporal_revisions_revision_check CHECK ((revision > 0)),
  CONSTRAINT temporal_revisions_pkey PRIMARY KEY (scope_id, entity_type, entity_id, revision)
);
CREATE INDEX IF NOT EXISTS temporal_revisions_time_idx ON framework_test.temporal_revisions (scope_id, entity_type, entity_id, occurred_at, revision);
CREATE TABLE IF NOT EXISTS framework_test.temporal_snapshots (
  scope_id text NOT NULL,
  entity_type text NOT NULL,
  entity_id text NOT NULL,
  revision bigint NOT NULL,
  occurred_at timestamp with time zone NOT NULL,
  state jsonb,
  CONSTRAINT temporal_snapshots_revision_check CHECK ((revision >= 0)),
  CONSTRAINT temporal_snapshots_pkey PRIMARY KEY (scope_id, entity_type, entity_id, revision)
);
CREATE INDEX IF NOT EXISTS temporal_snapshots_occurred_idx ON framework_test.temporal_snapshots (occurred_at);
INSERT INTO framework_test.xonava_schema_version (migration_id) VALUES ('temporal/0001_baseline') ON CONFLICT (migration_id) DO NOTHING;
