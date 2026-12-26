-- Domain events. The transactional outbox, its delivery records and the inbox of consumers.
INSERT INTO framework_test.xonava_schema_version (migration_id) VALUES ('events') ON CONFLICT (migration_id) DO NOTHING;
CREATE TABLE IF NOT EXISTS framework_test.inbox_records (
  record_key text NOT NULL,
  record jsonb NOT NULL,
  revision bigint DEFAULT 0 NOT NULL,
  CONSTRAINT inbox_records_pkey PRIMARY KEY (record_key)
);
CREATE INDEX IF NOT EXISTS inbox_records_due_idx ON framework_test.inbox_records (COALESCE((record ->> 'nextAttemptAt'::text), ''::text), record_key) WHERE ((record ->> 'state'::text) = ANY (ARRAY['pending'::text, 'retry_scheduled'::text]));
CREATE INDEX IF NOT EXISTS inbox_records_processed_idx ON framework_test.inbox_records (((record ->> 'state'::text)), ((record ->> 'processedAt'::text)));
CREATE TABLE IF NOT EXISTS framework_test.outbox_delivery_records (
  record_key text NOT NULL,
  record jsonb NOT NULL,
  revision bigint DEFAULT 0 NOT NULL,
  CONSTRAINT outbox_delivery_records_pkey PRIMARY KEY (record_key)
);
CREATE INDEX IF NOT EXISTS outbox_delivery_records_due_idx ON framework_test.outbox_delivery_records (COALESCE((record ->> 'nextAttemptAt'::text), ''::text), record_key) WHERE ((record ->> 'state'::text) = ANY (ARRAY['pending'::text, 'retry_scheduled'::text]));
CREATE INDEX IF NOT EXISTS outbox_delivery_records_published_idx ON framework_test.outbox_delivery_records (((record ->> 'state'::text)), ((record ->> 'publishedAt'::text)));
CREATE TABLE IF NOT EXISTS framework_test.outbox_events (
  id text NOT NULL,
  tenant_id text,
  idempotency_scope text NOT NULL,
  idempotency_key text NOT NULL,
  event_fingerprint text NOT NULL,
  event_type text NOT NULL,
  event_version integer NOT NULL,
  aggregate_type text NOT NULL,
  aggregate_id text NOT NULL,
  payload jsonb NOT NULL,
  provenance jsonb,
  occurred_at timestamp with time zone NOT NULL,
  created_at timestamp with time zone DEFAULT now() NOT NULL,
  seal text,
  seal_kid text,
  CONSTRAINT outbox_events_pkey PRIMARY KEY (id),
  CONSTRAINT outbox_events_scope_key_uq UNIQUE (idempotency_scope, idempotency_key)
);
CREATE INDEX IF NOT EXISTS outbox_events_created_idx ON framework_test.outbox_events (created_at, id);
INSERT INTO framework_test.xonava_schema_version (migration_id) VALUES ('events/0001_baseline') ON CONFLICT (migration_id) DO NOTHING;
