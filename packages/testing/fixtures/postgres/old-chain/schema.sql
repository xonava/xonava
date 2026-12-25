-- The schema the migration chain of 0.14 and the first 0.15 builds (0001_framework to 0025_quotas) left, dumped before that chain was removed.
-- Used to build an existing database for the adoption tests. Generated; do not edit.
CREATE SCHEMA framework_test;
CREATE TABLE framework_test.api_keys (
    id text NOT NULL,
    scope_id text NOT NULL,
    account_id text NOT NULL,
    secret_hash text NOT NULL,
    last_four text NOT NULL,
    scopes jsonb NOT NULL,
    created_by text NOT NULL,
    created_at timestamp with time zone NOT NULL,
    expires_at timestamp with time zone,
    revoked_at timestamp with time zone,
    revoked_by text,
    last_used_at timestamp with time zone,
    successor_key_id text,
    revision integer NOT NULL
);
CREATE TABLE framework_test.approval_decisions (
    id text NOT NULL,
    tenant_id text NOT NULL,
    approval_id text NOT NULL,
    approver_id text NOT NULL,
    approver text NOT NULL,
    decision text NOT NULL,
    input_digest text NOT NULL,
    reason text,
    decided_at_ms bigint NOT NULL,
    CONSTRAINT approval_decisions_decision_chk CHECK ((decision = ANY (ARRAY['approve'::text, 'reject'::text])))
);
CREATE TABLE framework_test.approval_proposals (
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
    CONSTRAINT approval_proposals_status_chk CHECK (((status = ANY (ARRAY['pending'::text, 'approved'::text, 'rejected'::text, 'withdrawn'::text, 'applied'::text])) AND ((closed_at_ms IS NULL) = (status = ANY (ARRAY['pending'::text, 'approved'::text])))))
);
CREATE TABLE framework_test.audit (
    id text NOT NULL,
    tenant_id text NOT NULL,
    record_id text NOT NULL,
    payload jsonb NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL
);
CREATE TABLE framework_test.audit_chain_heads (
    scope text NOT NULL,
    seq bigint NOT NULL,
    mac text NOT NULL
);
CREATE TABLE framework_test.audit_chain_markers (
    scope text NOT NULL,
    through_seq bigint NOT NULL,
    through_mac text NOT NULL,
    at_ms bigint NOT NULL,
    kid text NOT NULL,
    mac text NOT NULL
);
CREATE TABLE framework_test.audit_records (
    id text NOT NULL,
    created_at timestamp with time zone NOT NULL,
    tenant_id text,
    action text NOT NULL,
    resource_type text NOT NULL,
    resource_id text NOT NULL,
    actor_id text NOT NULL,
    actor_type text NOT NULL,
    old_value text,
    new_value text,
    metadata text,
    seal text,
    seal_kid text,
    field_digests text,
    erased text,
    chain_scope text,
    chain_seq bigint,
    chain_prev text,
    chain_mac text,
    chain_kid text,
    reason text
);
CREATE TABLE framework_test.cache_generations (
    scope text NOT NULL,
    generation bigint DEFAULT 0 NOT NULL
);
CREATE TABLE framework_test.ev1_business_effects (
    id text NOT NULL,
    value text NOT NULL
);
CREATE TABLE framework_test.finalizers (
    finalizer_key text NOT NULL,
    owner text NOT NULL,
    fence bigint NOT NULL,
    state text NOT NULL
);
CREATE TABLE framework_test.framework_notification_preferences (
    scope_id text NOT NULL,
    tenant_id text,
    recipient_id text NOT NULL,
    type text NOT NULL,
    channel text NOT NULL,
    enabled integer NOT NULL,
    updated_at text NOT NULL
);
CREATE TABLE framework_test.framework_notifications (
    id text NOT NULL,
    scope_id text NOT NULL,
    tenant_id text,
    recipient_id text NOT NULL,
    type text NOT NULL,
    payload_version integer NOT NULL,
    payload text NOT NULL,
    subject_type text,
    subject_id text,
    dedupe_key text NOT NULL,
    folder text NOT NULL,
    unread integer NOT NULL,
    created_at text NOT NULL,
    read_at text,
    expires_at text NOT NULL
);
CREATE TABLE framework_test.governance_gate (
    id integer NOT NULL
);
CREATE TABLE framework_test.governance_holds (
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
    CONSTRAINT governance_holds_kind_check CHECK ((kind = ANY (ARRAY['tenant'::text, 'entity'::text, 'resource'::text, 'subject'::text])))
);
CREATE TABLE framework_test.governance_requests (
    id text NOT NULL,
    tenant_id text NOT NULL,
    kind text NOT NULL,
    subject_type text NOT NULL,
    subject_id text NOT NULL,
    state text NOT NULL,
    revision integer NOT NULL,
    reason text NOT NULL,
    requested_by text NOT NULL,
    progress text NOT NULL,
    created_at timestamp with time zone NOT NULL,
    updated_at timestamp with time zone NOT NULL,
    expires_at timestamp with time zone
);
CREATE TABLE framework_test.governance_subject_keys (
    tenant_id text NOT NULL,
    subject_type text NOT NULL,
    subject_id text NOT NULL,
    wrapped_by text,
    wrapped text
);
CREATE TABLE framework_test.idempotency (
    scope text NOT NULL,
    key text NOT NULL,
    fingerprint text NOT NULL,
    status text NOT NULL,
    response jsonb
);
CREATE TABLE framework_test.idempotency_receipts (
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
    completed_at timestamp with time zone
);
CREATE TABLE framework_test.inbox_records (
    record_key text NOT NULL,
    record jsonb NOT NULL,
    revision bigint DEFAULT 0 NOT NULL
);
CREATE TABLE framework_test.j1_jobs (
    id text NOT NULL,
    worker_id text NOT NULL,
    claim_token text NOT NULL,
    attempt integer NOT NULL,
    lease_expires_at timestamp with time zone NOT NULL
);
CREATE TABLE framework_test.job_executions (
    id text NOT NULL,
    job_id text NOT NULL,
    attempt integer NOT NULL,
    worker_id text NOT NULL,
    status text NOT NULL,
    error_message text,
    started_at timestamp with time zone NOT NULL,
    finished_at timestamp with time zone NOT NULL
);
CREATE TABLE framework_test.job_progress (
    job_id text NOT NULL,
    attempt integer NOT NULL,
    sequence bigint NOT NULL,
    percent double precision,
    checkpoint jsonb,
    updated_at timestamp with time zone NOT NULL
);
CREATE TABLE framework_test.jobs (
    id text NOT NULL,
    job_type text NOT NULL,
    job_version integer NOT NULL,
    tenant_id text,
    scope text NOT NULL,
    scope_key text,
    payload text NOT NULL,
    status text NOT NULL,
    priority integer DEFAULT 0 NOT NULL,
    attempts integer DEFAULT 0 NOT NULL,
    max_attempts integer DEFAULT 3 NOT NULL,
    run_at timestamp with time zone NOT NULL,
    next_attempt_at timestamp with time zone,
    lease_owner text,
    lease_expires_at timestamp with time zone,
    claim_token text,
    idempotency_key text,
    idempotency_scope text NOT NULL,
    fingerprint text NOT NULL,
    correlation_id text,
    last_error text,
    result_payload text,
    metadata text,
    partition_key text,
    authority text,
    created_at timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
    started_at timestamp with time zone,
    completed_at timestamp with time zone,
    trace_context text
);
CREATE TABLE framework_test.lease_records (
    resource_key text NOT NULL,
    lease jsonb,
    revision bigint DEFAULT 0 NOT NULL
);
CREATE TABLE framework_test.leases (
    lease_key text NOT NULL,
    owner text NOT NULL,
    fence bigint NOT NULL,
    expires_at_ms bigint NOT NULL
);
CREATE TABLE framework_test.machine_identity_claims (
    id text NOT NULL,
    fingerprint text NOT NULL,
    target_id text NOT NULL
);
CREATE TABLE framework_test.outbox (
    id text NOT NULL,
    tenant_id text NOT NULL,
    payload jsonb NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL
);
CREATE TABLE framework_test.outbox_delivery_records (
    record_key text NOT NULL,
    record jsonb NOT NULL,
    revision bigint DEFAULT 0 NOT NULL
);
CREATE TABLE framework_test.outbox_events (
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
    seal_kid text
);
CREATE TABLE framework_test.quota_receipts (
    receipt_key text NOT NULL,
    scope_id text NOT NULL,
    bucket text NOT NULL,
    amount bigint NOT NULL,
    quota_limit bigint NOT NULL,
    used bigint NOT NULL,
    reset_at_ms bigint NOT NULL,
    released integer NOT NULL
);
CREATE TABLE framework_test.quota_windows (
    bucket text NOT NULL,
    scope_id text NOT NULL,
    quota_key text NOT NULL,
    used bigint NOT NULL,
    reset_at_ms bigint NOT NULL,
    CONSTRAINT quota_windows_used_check CHECK ((used >= 0))
);
CREATE TABLE framework_test.records (
    id text NOT NULL,
    tenant_id text NOT NULL,
    value jsonb NOT NULL,
    version integer DEFAULT 1 NOT NULL
);
CREATE TABLE framework_test.schedules (
    id text NOT NULL,
    scope text NOT NULL,
    scope_key text,
    job_type text NOT NULL,
    job_version integer NOT NULL,
    tenant_id text,
    payload text NOT NULL,
    cron_expression text NOT NULL,
    timezone text NOT NULL,
    enabled boolean DEFAULT true NOT NULL,
    overlap_policy text NOT NULL,
    misfire_policy text NOT NULL,
    next_run_at timestamp with time zone,
    last_run_at timestamp with time zone,
    last_status text,
    last_error text,
    lease_owner text,
    lease_expires_at timestamp with time zone,
    claim_token text,
    paused boolean DEFAULT false NOT NULL,
    effective_from timestamp with time zone,
    effective_until timestamp with time zone,
    remaining_occurrences integer,
    calendar_exclusion_key text,
    owner text,
    description text,
    failure_count integer DEFAULT 0 NOT NULL,
    authority text,
    quarantined_at timestamp with time zone,
    quarantine_reason text
);
CREATE TABLE framework_test.sequences (
    scope_id text NOT NULL,
    name text NOT NULL,
    period text NOT NULL,
    value bigint NOT NULL,
    CONSTRAINT sequences_value_check CHECK ((value > 0))
);
CREATE TABLE framework_test.service_accounts (
    id text NOT NULL,
    scope_id text NOT NULL,
    name text NOT NULL,
    status text NOT NULL,
    owner text NOT NULL,
    attributes jsonb NOT NULL,
    created_by text NOT NULL,
    created_at timestamp with time zone NOT NULL,
    updated_at timestamp with time zone NOT NULL,
    revision integer NOT NULL,
    CONSTRAINT service_accounts_status_check CHECK ((status = ANY (ARRAY['active'::text, 'disabled'::text])))
);
CREATE TABLE framework_test.tag_generations (
    tag text NOT NULL,
    generation integer NOT NULL
);
CREATE TABLE framework_test.temporal_heads (
    scope_id text NOT NULL,
    entity_type text NOT NULL,
    entity_id text NOT NULL,
    revision bigint NOT NULL,
    occurred_at timestamp with time zone NOT NULL,
    kind text NOT NULL,
    CONSTRAINT temporal_heads_check CHECK (((revision > 1) OR (kind = 'created'::text))),
    CONSTRAINT temporal_heads_kind_check CHECK ((kind = ANY (ARRAY['created'::text, 'updated'::text, 'deleted'::text, 'restored'::text]))),
    CONSTRAINT temporal_heads_revision_check CHECK ((revision > 0))
);
CREATE TABLE framework_test.temporal_revisions (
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
    CONSTRAINT temporal_revisions_revision_check CHECK ((revision > 0))
);
CREATE TABLE framework_test.temporal_snapshots (
    scope_id text NOT NULL,
    entity_type text NOT NULL,
    entity_id text NOT NULL,
    revision bigint NOT NULL,
    occurred_at timestamp with time zone NOT NULL,
    state jsonb,
    CONSTRAINT temporal_snapshots_revision_check CHECK ((revision >= 0))
);
CREATE TABLE framework_test.webhook_deliveries (
    id text NOT NULL,
    tenant_id text NOT NULL,
    endpoint_id text NOT NULL,
    event_id text NOT NULL,
    event_type text NOT NULL,
    body text NOT NULL,
    status text NOT NULL,
    attempts integer NOT NULL,
    generation integer NOT NULL,
    history text NOT NULL,
    created_at text NOT NULL,
    updated_at text NOT NULL
);
CREATE TABLE framework_test.webhook_endpoints (
    id text NOT NULL,
    tenant_id text NOT NULL,
    url text NOT NULL,
    description text NOT NULL,
    event_types text NOT NULL,
    status text NOT NULL,
    status_reason text,
    secrets text NOT NULL,
    consecutive_failures integer DEFAULT 0 NOT NULL,
    version integer NOT NULL,
    created_at text NOT NULL,
    updated_at text NOT NULL
);
CREATE TABLE framework_test.workflow_signals (
    id text NOT NULL,
    instance_id text NOT NULL,
    name text NOT NULL,
    payload jsonb NOT NULL,
    delivered_at timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
    seq bigint NOT NULL,
    consumed_at timestamp with time zone,
    consumed_revision bigint,
    closed_at timestamp with time zone,
    closed_reason text,
    CONSTRAINT workflow_signals_closed_chk CHECK ((((closed_at IS NULL) AND (closed_reason IS NULL)) OR ((closed_at IS NOT NULL) AND (closed_reason = ANY (ARRAY['terminal'::text, 'cancelled'::text])) AND (consumed_at IS NULL))))
);
ALTER TABLE framework_test.workflow_signals ALTER COLUMN seq ADD GENERATED ALWAYS AS IDENTITY (
    SEQUENCE NAME framework_test.workflow_signals_seq_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1
);
CREATE TABLE framework_test.workflows (
    id text NOT NULL,
    workflow_type text NOT NULL,
    workflow_version integer NOT NULL,
    execution_scope jsonb NOT NULL,
    status text NOT NULL,
    current_step text NOT NULL,
    variables jsonb NOT NULL,
    step_attempt integer DEFAULT 0 NOT NULL,
    compensation_stack jsonb DEFAULT '[]'::jsonb NOT NULL,
    waiting_signal text,
    wake_at timestamp with time zone,
    outcome text,
    failure jsonb,
    revision bigint DEFAULT 0 NOT NULL,
    lease_owner text,
    claim_token text,
    lease_expires_at timestamp with time zone,
    created_at timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
    updated_at timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
    resume_signal_id text,
    authority text,
    parent_id text,
    child_key text,
    depth integer DEFAULT 0 NOT NULL,
    settle_pending_at timestamp with time zone,
    root_id text,
    trace_context text,
    CONSTRAINT workflows_child_chk CHECK ((((parent_id IS NULL) AND (child_key IS NULL) AND (root_id IS NULL) AND (settle_pending_at IS NULL) AND (depth = 0)) OR ((parent_id IS NOT NULL) AND (child_key IS NOT NULL) AND (root_id IS NOT NULL) AND (depth >= 1))))
);
CREATE TABLE framework_test.xonava_schema_version (
    migration_id text NOT NULL,
    applied_at timestamp with time zone DEFAULT now() NOT NULL
);
ALTER TABLE ONLY framework_test.api_keys
    ADD CONSTRAINT api_keys_pkey PRIMARY KEY (id);
ALTER TABLE ONLY framework_test.approval_decisions
    ADD CONSTRAINT approval_decisions_pkey PRIMARY KEY (id);
ALTER TABLE ONLY framework_test.approval_proposals
    ADD CONSTRAINT approval_proposals_pkey PRIMARY KEY (id);
ALTER TABLE ONLY framework_test.audit_chain_heads
    ADD CONSTRAINT audit_chain_heads_pkey PRIMARY KEY (scope);
ALTER TABLE ONLY framework_test.audit_chain_markers
    ADD CONSTRAINT audit_chain_markers_pkey PRIMARY KEY (scope, through_seq);
ALTER TABLE ONLY framework_test.audit
    ADD CONSTRAINT audit_pkey PRIMARY KEY (id);
ALTER TABLE ONLY framework_test.audit_records
    ADD CONSTRAINT audit_records_pkey PRIMARY KEY (id);
ALTER TABLE ONLY framework_test.cache_generations
    ADD CONSTRAINT cache_generations_pkey PRIMARY KEY (scope);
ALTER TABLE ONLY framework_test.ev1_business_effects
    ADD CONSTRAINT ev1_business_effects_pkey PRIMARY KEY (id);
ALTER TABLE ONLY framework_test.finalizers
    ADD CONSTRAINT finalizers_pkey PRIMARY KEY (finalizer_key);
ALTER TABLE ONLY framework_test.framework_notification_preferences
    ADD CONSTRAINT framework_notification_preferences_pkey PRIMARY KEY (scope_id, recipient_id, type, channel);
ALTER TABLE ONLY framework_test.framework_notifications
    ADD CONSTRAINT framework_notifications_pkey PRIMARY KEY (id);
ALTER TABLE ONLY framework_test.governance_gate
    ADD CONSTRAINT governance_gate_pkey PRIMARY KEY (id);
ALTER TABLE ONLY framework_test.governance_holds
    ADD CONSTRAINT governance_holds_pkey PRIMARY KEY (id);
ALTER TABLE ONLY framework_test.governance_requests
    ADD CONSTRAINT governance_requests_pkey PRIMARY KEY (id);
ALTER TABLE ONLY framework_test.governance_subject_keys
    ADD CONSTRAINT governance_subject_keys_pkey PRIMARY KEY (tenant_id, subject_type, subject_id);
ALTER TABLE ONLY framework_test.idempotency
    ADD CONSTRAINT idempotency_pkey PRIMARY KEY (scope, key);
ALTER TABLE ONLY framework_test.idempotency_receipts
    ADD CONSTRAINT idempotency_receipts_id_uq UNIQUE (id);
ALTER TABLE ONLY framework_test.idempotency_receipts
    ADD CONSTRAINT idempotency_receipts_pkey PRIMARY KEY (scope, key);
ALTER TABLE ONLY framework_test.inbox_records
    ADD CONSTRAINT inbox_records_pkey PRIMARY KEY (record_key);
ALTER TABLE ONLY framework_test.j1_jobs
    ADD CONSTRAINT j1_jobs_pkey PRIMARY KEY (id);
ALTER TABLE ONLY framework_test.job_executions
    ADD CONSTRAINT job_executions_pkey PRIMARY KEY (id);
ALTER TABLE ONLY framework_test.job_progress
    ADD CONSTRAINT job_progress_pkey PRIMARY KEY (job_id);
ALTER TABLE ONLY framework_test.jobs
    ADD CONSTRAINT jobs_idempotency_uq UNIQUE (idempotency_scope, idempotency_key);
ALTER TABLE ONLY framework_test.jobs
    ADD CONSTRAINT jobs_pkey PRIMARY KEY (id);
ALTER TABLE ONLY framework_test.lease_records
    ADD CONSTRAINT lease_records_pkey PRIMARY KEY (resource_key);
ALTER TABLE ONLY framework_test.leases
    ADD CONSTRAINT leases_pkey PRIMARY KEY (lease_key);
ALTER TABLE ONLY framework_test.machine_identity_claims
    ADD CONSTRAINT machine_identity_claims_pkey PRIMARY KEY (id);
ALTER TABLE ONLY framework_test.outbox_delivery_records
    ADD CONSTRAINT outbox_delivery_records_pkey PRIMARY KEY (record_key);
ALTER TABLE ONLY framework_test.outbox_events
    ADD CONSTRAINT outbox_events_pkey PRIMARY KEY (id);
ALTER TABLE ONLY framework_test.outbox_events
    ADD CONSTRAINT outbox_events_scope_key_uq UNIQUE (idempotency_scope, idempotency_key);
ALTER TABLE ONLY framework_test.outbox
    ADD CONSTRAINT outbox_pkey PRIMARY KEY (id);
ALTER TABLE ONLY framework_test.quota_receipts
    ADD CONSTRAINT quota_receipts_pkey PRIMARY KEY (receipt_key);
ALTER TABLE ONLY framework_test.quota_windows
    ADD CONSTRAINT quota_windows_pkey PRIMARY KEY (bucket);
ALTER TABLE ONLY framework_test.records
    ADD CONSTRAINT records_pkey PRIMARY KEY (id);
ALTER TABLE ONLY framework_test.schedules
    ADD CONSTRAINT schedules_pkey PRIMARY KEY (id);
ALTER TABLE ONLY framework_test.sequences
    ADD CONSTRAINT sequences_pkey PRIMARY KEY (scope_id, name, period);
ALTER TABLE ONLY framework_test.service_accounts
    ADD CONSTRAINT service_accounts_pkey PRIMARY KEY (id);
ALTER TABLE ONLY framework_test.tag_generations
    ADD CONSTRAINT tag_generations_pkey PRIMARY KEY (tag);
ALTER TABLE ONLY framework_test.temporal_heads
    ADD CONSTRAINT temporal_heads_pkey PRIMARY KEY (scope_id, entity_type, entity_id);
ALTER TABLE ONLY framework_test.temporal_revisions
    ADD CONSTRAINT temporal_revisions_pkey PRIMARY KEY (scope_id, entity_type, entity_id, revision);
ALTER TABLE ONLY framework_test.temporal_snapshots
    ADD CONSTRAINT temporal_snapshots_pkey PRIMARY KEY (scope_id, entity_type, entity_id, revision);
ALTER TABLE ONLY framework_test.webhook_deliveries
    ADD CONSTRAINT webhook_deliveries_pkey PRIMARY KEY (id);
ALTER TABLE ONLY framework_test.webhook_endpoints
    ADD CONSTRAINT webhook_endpoints_pkey PRIMARY KEY (id);
ALTER TABLE ONLY framework_test.workflow_signals
    ADD CONSTRAINT workflow_signals_pkey PRIMARY KEY (instance_id, id);
ALTER TABLE ONLY framework_test.workflow_signals
    ADD CONSTRAINT workflow_signals_seq_uq UNIQUE (seq);
ALTER TABLE ONLY framework_test.workflows
    ADD CONSTRAINT workflows_pkey PRIMARY KEY (id);
ALTER TABLE ONLY framework_test.xonava_schema_version
    ADD CONSTRAINT xonava_schema_version_pkey PRIMARY KEY (migration_id);
CREATE INDEX api_keys_account_idx ON framework_test.api_keys USING btree (scope_id, account_id, id);
CREATE INDEX api_keys_expires_idx ON framework_test.api_keys USING btree (expires_at);
CREATE INDEX api_keys_revoked_idx ON framework_test.api_keys USING btree (revoked_at);
CREATE UNIQUE INDEX approval_decisions_approver_uq ON framework_test.approval_decisions USING btree (approval_id, approver_id);
CREATE INDEX approval_proposals_closed_idx ON framework_test.approval_proposals USING btree (status, closed_at_ms);
CREATE INDEX approval_proposals_expiry_idx ON framework_test.approval_proposals USING btree (status, expires_at_ms);
CREATE INDEX approval_proposals_resource_idx ON framework_test.approval_proposals USING btree (tenant_id, resource_type, resource_id, created_at_ms);
CREATE INDEX approval_proposals_status_idx ON framework_test.approval_proposals USING btree (tenant_id, status, created_at_ms);
CREATE INDEX approval_proposals_tenant_idx ON framework_test.approval_proposals USING btree (tenant_id, created_at_ms);
CREATE UNIQUE INDEX audit_records_chain_uq ON framework_test.audit_records USING btree (chain_scope, chain_seq);
CREATE INDEX audit_records_created_idx ON framework_test.audit_records USING btree (created_at);
CREATE INDEX audit_records_pending_idx ON framework_test.audit_records USING btree (created_at, id) WHERE ((seal IS NOT NULL) AND (chain_seq IS NULL));
CREATE UNIQUE INDEX framework_notifications_dedupe_uq ON framework_test.framework_notifications USING btree (scope_id, recipient_id, type, dedupe_key);
CREATE INDEX framework_notifications_expiry_idx ON framework_test.framework_notifications USING btree (expires_at);
CREATE INDEX framework_notifications_folder_idx ON framework_test.framework_notifications USING btree (scope_id, recipient_id, folder, id);
CREATE INDEX framework_notifications_unread_idx ON framework_test.framework_notifications USING btree (scope_id, recipient_id, folder, unread, id);
CREATE INDEX governance_holds_active_idx ON framework_test.governance_holds USING btree (tenant_id, id) WHERE (released_at IS NULL);
CREATE INDEX governance_holds_scope_idx ON framework_test.governance_holds USING btree (scope_id) WHERE (released_at IS NULL);
CREATE INDEX governance_requests_subject_idx ON framework_test.governance_requests USING btree (tenant_id, subject_type, subject_id);
CREATE INDEX idempotency_receipts_abandoned_idx ON framework_test.idempotency_receipts USING btree (created_at) WHERE (status = 'in-progress'::text);
CREATE INDEX idempotency_receipts_completed_idx ON framework_test.idempotency_receipts USING btree (completed_at) WHERE (status = 'completed'::text);
CREATE INDEX idempotency_receipts_finalizer_idx ON framework_test.idempotency_receipts USING btree (finalizer_claim_expires_at) WHERE ((status = 'business-committed'::text) AND (pending_invalidations IS NOT NULL));
CREATE INDEX inbox_records_due_idx ON framework_test.inbox_records USING btree (COALESCE((record ->> 'nextAttemptAt'::text), ''::text), record_key) WHERE ((record ->> 'state'::text) = ANY (ARRAY['pending'::text, 'retry_scheduled'::text]));
CREATE INDEX inbox_records_processed_idx ON framework_test.inbox_records USING btree (((record ->> 'state'::text)), ((record ->> 'processedAt'::text)));
CREATE INDEX job_executions_job_idx ON framework_test.job_executions USING btree (job_id);
CREATE INDEX jobs_claim_idx ON framework_test.jobs USING btree (priority, run_at, id) WHERE (status = ANY (ARRAY['pending'::text, 'retrying'::text, 'running'::text]));
CREATE INDEX jobs_completed_idx ON framework_test.jobs USING btree (status, completed_at);
CREATE INDEX jobs_correlation_idx ON framework_test.jobs USING btree (correlation_id, run_at);
CREATE INDEX jobs_due_idx ON framework_test.jobs USING btree (status, next_attempt_at, priority);
CREATE INDEX jobs_list_idx ON framework_test.jobs USING btree (scope, tenant_id, id);
CREATE INDEX jobs_list_status_idx ON framework_test.jobs USING btree (scope, tenant_id, status, id);
CREATE INDEX jobs_partition_head_idx ON framework_test.jobs USING btree (partition_key, scope, tenant_id, status) WHERE (partition_key IS NOT NULL);
CREATE INDEX jobs_tenant_claim_idx ON framework_test.jobs USING btree (tenant_id, priority, run_at, id) WHERE (status = ANY (ARRAY['pending'::text, 'retrying'::text, 'running'::text]));
CREATE INDEX jobs_waiting_idx ON framework_test.jobs USING btree (COALESCE(next_attempt_at, run_at)) WHERE (status = ANY (ARRAY['pending'::text, 'retrying'::text]));
CREATE INDEX machine_identity_claims_target_idx ON framework_test.machine_identity_claims USING btree (target_id);
CREATE INDEX outbox_delivery_records_due_idx ON framework_test.outbox_delivery_records USING btree (COALESCE((record ->> 'nextAttemptAt'::text), ''::text), record_key) WHERE ((record ->> 'state'::text) = ANY (ARRAY['pending'::text, 'retry_scheduled'::text]));
CREATE INDEX outbox_delivery_records_published_idx ON framework_test.outbox_delivery_records USING btree (((record ->> 'state'::text)), ((record ->> 'publishedAt'::text)));
CREATE INDEX outbox_events_created_idx ON framework_test.outbox_events USING btree (created_at, id);
CREATE INDEX quota_receipts_reset_idx ON framework_test.quota_receipts USING btree (reset_at_ms);
CREATE INDEX quota_windows_reset_idx ON framework_test.quota_windows USING btree (reset_at_ms);
CREATE INDEX records_tenant_idx ON framework_test.records USING btree (tenant_id, id);
CREATE INDEX schedules_due_idx ON framework_test.schedules USING btree (enabled, next_run_at);
CREATE INDEX sequences_name_period_idx ON framework_test.sequences USING btree (name, period);
CREATE INDEX service_accounts_scope_idx ON framework_test.service_accounts USING btree (scope_id, id);
CREATE INDEX temporal_revisions_time_idx ON framework_test.temporal_revisions USING btree (scope_id, entity_type, entity_id, occurred_at, revision);
CREATE INDEX temporal_snapshots_occurred_idx ON framework_test.temporal_snapshots USING btree (occurred_at);
CREATE INDEX webhook_deliveries_endpoint_idx ON framework_test.webhook_deliveries USING btree (tenant_id, endpoint_id, id);
CREATE UNIQUE INDEX webhook_deliveries_event_uq ON framework_test.webhook_deliveries USING btree (endpoint_id, event_id);
CREATE INDEX webhook_deliveries_prune_idx ON framework_test.webhook_deliveries USING btree (status, updated_at);
CREATE INDEX webhook_endpoints_tenant_idx ON framework_test.webhook_endpoints USING btree (tenant_id, id);
CREATE INDEX workflow_signals_closed_idx ON framework_test.workflow_signals USING btree (closed_at) WHERE (closed_at IS NOT NULL);
CREATE INDEX workflow_signals_consumed_idx ON framework_test.workflow_signals USING btree (consumed_at) WHERE (consumed_at IS NOT NULL);
CREATE INDEX workflow_signals_id_idx ON framework_test.workflow_signals USING btree (id);
CREATE INDEX workflow_signals_pending_idx ON framework_test.workflow_signals USING btree (instance_id, name, seq) WHERE ((consumed_at IS NULL) AND (closed_at IS NULL));
CREATE INDEX workflows_due_idx ON framework_test.workflows USING btree (status, wake_at, lease_expires_at, updated_at);
CREATE UNIQUE INDEX workflows_parent_key_uq ON framework_test.workflows USING btree (parent_id, child_key) WHERE (parent_id IS NOT NULL);
CREATE INDEX workflows_root_idx ON framework_test.workflows USING btree (root_id) WHERE (root_id IS NOT NULL);
CREATE INDEX workflows_settle_idx ON framework_test.workflows USING btree (settle_pending_at) WHERE (settle_pending_at IS NOT NULL);
CREATE INDEX workflows_status_id_idx ON framework_test.workflows USING btree (status, id);
CREATE INDEX workflows_status_updated_idx ON framework_test.workflows USING btree (status, updated_at);
CREATE INDEX workflows_type_id_idx ON framework_test.workflows USING btree (workflow_type, id);
ALTER TABLE ONLY framework_test.approval_decisions
    ADD CONSTRAINT approval_decisions_approval_fkey FOREIGN KEY (approval_id) REFERENCES framework_test.approval_proposals(id) ON DELETE CASCADE;
ALTER TABLE ONLY framework_test.workflow_signals
    ADD CONSTRAINT workflow_signals_instance_id_fkey FOREIGN KEY (instance_id) REFERENCES framework_test.workflows(id) ON DELETE CASCADE;
INSERT INTO framework_test.governance_gate (id) VALUES (1);
INSERT INTO framework_test.xonava_schema_version (migration_id) VALUES ('0001_framework'), ('0002_workflow_signal_buffering'), ('0003_job_partition_head_index'), ('0004_lease_records'), ('0005_job_scope_key'), ('0006_schema_version'), ('0007_schedule_failure_count'), ('0008_workflow_signal_scope'), ('0009_durable_execution_authority'), ('0010_remaining_framework_tables'), ('0011_quarantine_and_retention'), ('0012_workflow_children'), ('0013_indexes_and_retention'), ('0014_dispatch_indexes'), ('0015_audit_chain'), ('0016_tenant_fairness'), ('0017_audit_reason'), ('0018_approvals'), ('0019_machine_identity'), ('0020_webhooks'), ('0021_data_governance'), ('0022_trace_context'), ('0023_audit_coverage'), ('0024_notifications'), ('0025_quotas');
