-- Domain sequences. Gapless numbering, for example of invoices.
INSERT INTO framework_test.xonava_schema_version (migration_id) VALUES ('sequences') ON CONFLICT (migration_id) DO NOTHING;
CREATE TABLE IF NOT EXISTS framework_test.sequences (
  scope_id text NOT NULL,
  name text NOT NULL,
  period text NOT NULL,
  value bigint NOT NULL,
  CONSTRAINT sequences_value_check CHECK ((value > 0)),
  CONSTRAINT sequences_pkey PRIMARY KEY (scope_id, name, period)
);
CREATE INDEX IF NOT EXISTS sequences_name_period_idx ON framework_test.sequences (name, period);
INSERT INTO framework_test.xonava_schema_version (migration_id) VALUES ('sequences/0001_baseline') ON CONFLICT (migration_id) DO NOTHING;
