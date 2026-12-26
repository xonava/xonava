-- Domain cache. Tag generations: the shared counters that retire cached answers.
INSERT INTO framework_test.xonava_schema_version (migration_id) VALUES ('cache') ON CONFLICT (migration_id) DO NOTHING;
CREATE TABLE IF NOT EXISTS framework_test.tag_generations (
  tag text NOT NULL,
  generation integer NOT NULL,
  CONSTRAINT tag_generations_pkey PRIMARY KEY (tag)
);
INSERT INTO framework_test.xonava_schema_version (migration_id) VALUES ('cache/0001_baseline') ON CONFLICT (migration_id) DO NOTHING;
