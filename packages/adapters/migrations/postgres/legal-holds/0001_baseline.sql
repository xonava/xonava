-- Domain legal-holds. Legal holds. Every delete of a framework store reads them, so the domains with a delete depend on this one.
INSERT INTO framework_test.xonava_schema_version (migration_id) VALUES ('legal-holds') ON CONFLICT (migration_id) DO NOTHING;
CREATE TABLE IF NOT EXISTS framework_test.governance_gate (
  id integer NOT NULL,
  CONSTRAINT governance_gate_pkey PRIMARY KEY (id)
);
CREATE TABLE IF NOT EXISTS framework_test.governance_holds (
  id text NOT NULL,
  tenant_id text NOT NULL,
  scope_id text NOT NULL,
  kind text NOT NULL,
  target_type text,
  target_id text,
  reason text NOT NULL,
  placed_by text NOT NULL,
  placed_at timestamp with time zone NOT NULL,
  released_at timestamp with time zone,
  released_by text,
  release_reason text,
  CONSTRAINT governance_holds_kind_check CHECK ((kind = ANY (ARRAY['tenant'::text, 'entity'::text, 'resource'::text, 'subject'::text]))),
  CONSTRAINT governance_holds_pkey PRIMARY KEY (id)
);
CREATE INDEX IF NOT EXISTS governance_holds_active_idx ON framework_test.governance_holds (tenant_id, id) WHERE (released_at IS NULL);
CREATE INDEX IF NOT EXISTS governance_holds_scope_idx ON framework_test.governance_holds (scope_id) WHERE (released_at IS NULL);
INSERT INTO framework_test.governance_gate (id) VALUES (1) ON CONFLICT (id) DO NOTHING;
INSERT INTO framework_test.xonava_schema_version (migration_id) VALUES ('legal-holds/0001_baseline') ON CONFLICT (migration_id) DO NOTHING;
