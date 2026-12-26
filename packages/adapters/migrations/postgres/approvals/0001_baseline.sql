-- Domain approvals. Proposals and the decisions on them.
INSERT INTO framework_test.xonava_schema_version (migration_id) VALUES ('approvals') ON CONFLICT (migration_id) DO NOTHING;
CREATE TABLE IF NOT EXISTS framework_test.approval_proposals (
  id text NOT NULL,
  tenant_id text NOT NULL,
  operation_key text NOT NULL,
  definition_version integer NOT NULL,
  status text NOT NULL,
  revision integer NOT NULL,
  payload text NOT NULL,
  input_digest text NOT NULL,
  proposer_id text NOT NULL,
  proposer_authority text NOT NULL,
  resource_type text NOT NULL,
  resource_id text NOT NULL,
  resource_version text NOT NULL,
  required_approvals integer NOT NULL,
  created_at_ms bigint NOT NULL,
  expires_at_ms bigint NOT NULL,
  closed_at_ms bigint,
  CONSTRAINT approval_proposals_required_chk CHECK (((required_approvals >= 1) AND (required_approvals <= 10))),
  CONSTRAINT approval_proposals_status_chk CHECK (((status = ANY (ARRAY['pending'::text, 'approved'::text, 'rejected'::text, 'withdrawn'::text, 'applied'::text])) AND ((closed_at_ms IS NULL) = (status = ANY (ARRAY['pending'::text, 'approved'::text]))))),
  CONSTRAINT approval_proposals_pkey PRIMARY KEY (id)
);
CREATE INDEX IF NOT EXISTS approval_proposals_closed_idx ON framework_test.approval_proposals (status, closed_at_ms);
CREATE INDEX IF NOT EXISTS approval_proposals_expiry_idx ON framework_test.approval_proposals (status, expires_at_ms);
CREATE INDEX IF NOT EXISTS approval_proposals_resource_idx ON framework_test.approval_proposals (tenant_id, resource_type, resource_id, created_at_ms);
CREATE INDEX IF NOT EXISTS approval_proposals_status_idx ON framework_test.approval_proposals (tenant_id, status, created_at_ms);
CREATE INDEX IF NOT EXISTS approval_proposals_tenant_idx ON framework_test.approval_proposals (tenant_id, created_at_ms);
CREATE TABLE IF NOT EXISTS framework_test.approval_decisions (
  id text NOT NULL,
  tenant_id text NOT NULL,
  approval_id text NOT NULL,
  approver_id text NOT NULL,
  approver text NOT NULL,
  decision text NOT NULL,
  input_digest text NOT NULL,
  reason text,
  decided_at_ms bigint NOT NULL,
  CONSTRAINT approval_decisions_decision_chk CHECK ((decision = ANY (ARRAY['approve'::text, 'reject'::text]))),
  CONSTRAINT approval_decisions_pkey PRIMARY KEY (id),
  CONSTRAINT approval_decisions_approval_fkey FOREIGN KEY (approval_id) REFERENCES framework_test.approval_proposals(id) ON DELETE CASCADE
);
CREATE UNIQUE INDEX IF NOT EXISTS approval_decisions_approver_uq ON framework_test.approval_decisions (approval_id, approver_id);
INSERT INTO framework_test.xonava_schema_version (migration_id) VALUES ('approvals/0001_baseline') ON CONFLICT (migration_id) DO NOTHING;
