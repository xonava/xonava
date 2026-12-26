-- Domain idempotency. Receipts that make a repeated request answer once.
INSERT INTO framework_test.xonava_schema_version (migration_id) VALUES ('idempotency') ON CONFLICT (migration_id) DO NOTHING;
CREATE TABLE IF NOT EXISTS framework_test.idempotency_receipts (
  id text NOT NULL,
  scope text NOT NULL,
  key text NOT NULL,
  fingerprint text NOT NULL,
  token text NOT NULL,
  status text NOT NULL,
  result text,
  resource_entity text,
  resource_id text,
  resource_version text,
  pending_invalidations text,
  finalizer_claim_owner text,
  finalizer_claim_token text,
  finalizer_claim_expires_at timestamp with time zone,
  created_at timestamp with time zone DEFAULT now() NOT NULL,
  completed_at timestamp with time zone,
  CONSTRAINT idempotency_receipts_id_uq UNIQUE (id),
  CONSTRAINT idempotency_receipts_pkey PRIMARY KEY (scope, key)
);
CREATE INDEX IF NOT EXISTS idempotency_receipts_abandoned_idx ON framework_test.idempotency_receipts (created_at) WHERE (status = 'in-progress'::text);
CREATE INDEX IF NOT EXISTS idempotency_receipts_completed_idx ON framework_test.idempotency_receipts (completed_at) WHERE (status = 'completed'::text);
CREATE INDEX IF NOT EXISTS idempotency_receipts_finalizer_idx ON framework_test.idempotency_receipts (finalizer_claim_expires_at) WHERE ((status = 'business-committed'::text) AND (pending_invalidations IS NOT NULL));
INSERT INTO framework_test.xonava_schema_version (migration_id) VALUES ('idempotency/0001_baseline') ON CONFLICT (migration_id) DO NOTHING;
