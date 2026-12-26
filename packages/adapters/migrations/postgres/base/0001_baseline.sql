-- Domain base. The table that records which domains and migrations this database holds. Always applied first.
CREATE SCHEMA IF NOT EXISTS framework_test;
CREATE TABLE IF NOT EXISTS framework_test.xonava_schema_version (
  migration_id text NOT NULL,
  applied_at timestamp with time zone DEFAULT now() NOT NULL,
  CONSTRAINT xonava_schema_version_pkey PRIMARY KEY (migration_id)
);
INSERT INTO framework_test.xonava_schema_version (migration_id) VALUES ('base') ON CONFLICT (migration_id) DO NOTHING;
INSERT INTO framework_test.xonava_schema_version (migration_id) VALUES ('base/0001_baseline') ON CONFLICT (migration_id) DO NOTHING;
