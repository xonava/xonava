-- Domain leases. Leases: one holder at a time for a named resource.
INSERT INTO framework_test.xonava_schema_version (migration_id) VALUES ('leases') ON CONFLICT (migration_id) DO NOTHING;
CREATE TABLE IF NOT EXISTS framework_test.lease_records (
  resource_key text NOT NULL,
  lease jsonb,
  revision bigint DEFAULT 0 NOT NULL,
  CONSTRAINT lease_records_pkey PRIMARY KEY (resource_key)
);
INSERT INTO framework_test.xonava_schema_version (migration_id) VALUES ('leases/0001_baseline') ON CONFLICT (migration_id) DO NOTHING;
