import { ConfigurationError } from "@xonava/core/domain"

/**
 * The domains of the framework schema and the domains each one needs, in the order they are applied. A domain needs another when its
 * statements read or reference the other's tables: every delete reads the legal holds, and a due schedule adds a job.
 * `migrations/<database>/<domain>/` holds the files of a domain; a new migration is added inside its domain.
 */
const DEPENDENCIES = {
  base: [],
  "legal-holds": ["base"],
  governance: ["legal-holds"],
  audit: ["legal-holds"],
  idempotency: ["legal-holds"],
  events: ["legal-holds"],
  cache: ["base"],
  leases: ["base"],
  jobs: ["legal-holds"],
  schedules: ["jobs"],
  workflows: ["legal-holds"],
  temporal: ["legal-holds"],
  sequences: ["legal-holds"],
  quotas: ["legal-holds"],
  approvals: ["legal-holds"],
  "machine-identity": ["legal-holds"],
  webhooks: ["legal-holds"],
  notifications: ["legal-holds"],
  /** Tables no shipped store uses (the framework's own tests and examples write to them). */
  reference: ["workflows"],
} as const

export type FrameworkDomain = keyof typeof DEPENDENCIES
export type FrameworkDatabase = "postgres" | "mysql" | "d1"

/** Every domain, in the order they are applied. */
export const FRAMEWORK_DOMAINS: readonly FrameworkDomain[] = Object.freeze(Object.keys(DEPENDENCIES) as FrameworkDomain[])

/** The domains a domain needs directly. */
export const FRAMEWORK_DOMAIN_DEPENDENCIES: Readonly<Record<FrameworkDomain, readonly FrameworkDomain[]>> = Object.freeze(DEPENDENCIES)

/**
 * The domains a selection stands for: the named ones and everything they need, in order; every domain when nothing is selected.
 * Domains that are needed are added, not asked for, so the same selection means the same tables everywhere.
 */
export function resolveFrameworkDomains(selection?: unknown): readonly FrameworkDomain[] {
  if (selection === undefined) return FRAMEWORK_DOMAINS
  const allowed = FRAMEWORK_DOMAINS.join(", ")
  if (!Array.isArray(selection) || selection.length === 0) throw new ConfigurationError(`Framework domains must be a non-empty list. Fix: leave domains out for all of them, or name some of ${allowed}.`)
  const wanted = new Set<FrameworkDomain>(["base"])
  const add = (name: FrameworkDomain): void => { wanted.add(name); DEPENDENCIES[name].forEach(add) }
  for (const name of selection as unknown[]) {
    if (typeof name !== "string" || !Object.hasOwn(DEPENDENCIES, name)) throw new ConfigurationError(`Unknown framework domain "${String(name).replace(/[^A-Za-z0-9_-]/g, "").slice(0, 64)}". Fix: use ${allowed}.`)
    add(name as FrameworkDomain)
  }
  return Object.freeze(FRAMEWORK_DOMAINS.filter((name) => wanted.has(name)))
}

/** The domain of a migration id (`jobs/0001_baseline` is of `jobs`), or of a domain's own record (`jobs`). */
export const domainOfMigration = (id: string): string => id.split("/", 1)[0]!

/** The ids among `shipped` that belong to `domains`, in order. */
export const migrationsOf = (shipped: readonly string[], domains: readonly FrameworkDomain[]): readonly string[] => shipped.filter((id) => (domains as readonly string[]).includes(domainOfMigration(id)))

/** What an operator runs to add domains. */
export const addDomainsCommand = (domains: readonly string[]): string => `xonava migrate apply --domains ${domains.join(",")} --yes`

/** The tables each domain creates, by the names its migrations use. */
const TABLES: Readonly<Record<FrameworkDatabase, Readonly<Record<FrameworkDomain, readonly string[]>>>> = {
  postgres: {
    base: ["xonava_schema_version"],
    "legal-holds": ["governance_gate", "governance_holds"],
    governance: ["governance_requests", "governance_subject_keys"],
    audit: ["audit_chain_heads", "audit_chain_markers", "audit_records"],
    idempotency: ["idempotency_receipts"],
    events: ["inbox_records", "outbox_delivery_records", "outbox_events"],
    cache: ["tag_generations"],
    leases: ["lease_records"],
    jobs: ["job_executions", "job_progress", "jobs"],
    schedules: ["schedules"],
    workflows: ["workflows", "workflow_signals"],
    temporal: ["temporal_heads", "temporal_revisions", "temporal_snapshots"],
    sequences: ["sequences"],
    quotas: ["quota_receipts", "quota_windows"],
    approvals: ["approval_proposals", "approval_decisions"],
    "machine-identity": ["api_keys", "machine_identity_claims", "service_accounts"],
    webhooks: ["webhook_deliveries", "webhook_endpoints"],
    notifications: ["framework_notification_preferences", "framework_notifications"],
    reference: ["audit", "cache_generations", "ev1_business_effects", "finalizers", "idempotency", "j1_jobs", "leases", "outbox", "records"],
  },
  mysql: {
    base: ["xonava_schema_version"],
    "legal-holds": ["governance_gate", "governance_holds"],
    governance: ["governance_requests", "governance_subject_keys"],
    audit: ["audit", "audit_chain_heads", "audit_chain_markers"],
    idempotency: ["idempotency"],
    events: ["atomic_records", "outbox"],
    cache: ["cache_generations"],
    leases: ["leases"],
    jobs: ["job_executions", "job_progress", "jobs"],
    schedules: ["schedules"],
    workflows: ["workflow_signals", "workflows"],
    temporal: ["temporal_heads", "temporal_revisions", "temporal_snapshots"],
    sequences: ["sequences"],
    quotas: ["quota_receipts", "quota_windows"],
    approvals: ["approval_proposals", "approval_decisions"],
    "machine-identity": ["api_keys", "machine_identity_claims", "service_accounts"],
    webhooks: ["webhook_deliveries", "webhook_endpoints"],
    notifications: ["framework_notification_preferences", "framework_notifications"],
    reference: ["records"],
  },
  d1: {
    // Every atomic batch on D1 writes its guard rows here, whatever domain it is about.
    base: ["xonava_schema_version", "idempotency_assertions"],
    "legal-holds": ["framework_governance_holds"],
    governance: ["framework_governance_requests", "framework_governance_subject_keys"],
    audit: ["audit_chain_markers", "audit_records"],
    idempotency: ["idempotency_receipts"],
    events: ["framework_inbox_records", "framework_outbox_delivery_records", "outbox_events"],
    cache: ["tag_generations"],
    leases: ["framework_lease_records"],
    jobs: ["job_executions", "job_progress", "jobs"],
    schedules: ["schedules"],
    workflows: ["framework_workflows", "framework_workflow_signals"],
    temporal: ["framework_temporal_heads", "framework_temporal_revisions", "framework_temporal_snapshots"],
    sequences: ["framework_sequences"],
    quotas: ["framework_quota_receipts", "framework_quota_windows"],
    approvals: ["approval_proposals", "approval_decisions"],
    "machine-identity": ["api_keys", "machine_identity_claims", "service_accounts"],
    webhooks: ["webhook_deliveries", "webhook_endpoints"],
    notifications: ["framework_notification_preferences", "framework_notifications"],
    reference: ["framework_audit", "framework_cache_generations", "framework_ev1_business_effects", "framework_finalizers", "framework_idempotency", "framework_j1_jobs", "framework_job_progress", "framework_leases", "framework_outbox", "framework_records", "framework_workflow_signals_before_0008"],
  },
}

const domainsByTable = (database: FrameworkDatabase): ReadonlyMap<string, FrameworkDomain> =>
  new Map(FRAMEWORK_DOMAINS.flatMap((domain) => TABLES[database][domain].map((name) => [name, domain] as const)))

/** The domain of every table the migrations of a database create, by table name. */
export const FRAMEWORK_TABLE_DOMAINS: Readonly<Record<FrameworkDatabase, ReadonlyMap<string, FrameworkDomain>>> = Object.freeze({
  postgres: domainsByTable("postgres"), mysql: domainsByTable("mysql"), d1: domainsByTable("d1"),
})

/**
 * The records of the migration chain that shipped up to 0.14, plus the quota file of the first 0.15 builds. A database that records
 * exactly the chain of 0.14, with or without that file, holds the tables the domains create, so `migrate` adopts it. The records stay:
 * instances of the older version still read them while a rollout runs.
 */
export const LEGACY_CHAINS: Readonly<Record<FrameworkDatabase, { readonly release: readonly string[]; readonly quotas: string }>> = Object.freeze({
  postgres: { quotas: "0025_quotas", release: [
    "0001_framework", "0002_workflow_signal_buffering", "0003_job_partition_head_index", "0004_lease_records",
    "0005_job_scope_key", "0006_schema_version", "0007_schedule_failure_count", "0008_workflow_signal_scope",
    "0009_durable_execution_authority", "0010_remaining_framework_tables", "0011_quarantine_and_retention", "0012_workflow_children",
    "0013_indexes_and_retention", "0014_dispatch_indexes", "0015_audit_chain", "0016_tenant_fairness",
    "0017_audit_reason", "0018_approvals", "0019_machine_identity", "0020_webhooks",
    "0021_data_governance", "0022_trace_context", "0023_audit_coverage", "0024_notifications",
  ] },
  mysql: { quotas: "0027_quotas", release: [
    "0001_framework", "0002_workflow_signal_buffering", "0003_schedule_next_run_nullable", "0004_job_partition_head_index",
    "0005_job_scope_key", "0006_byte_exact_identifiers", "0007_schema_version", "0008_schedule_failure_count",
    "0009_workflow_signal_scope", "0010_durable_execution_authority", "0011_utc_timestamp_defaults", "0012_quarantine_and_retention",
    "0013_idempotency_scope_width", "0014_workflow_children", "0015_indexes_and_retention", "0016_dispatch_indexes",
    "0017_audit_chain", "0018_tenant_fairness", "0019_audit_reason", "0020_approvals",
    "0021_machine_identity", "0022_webhooks", "0023_data_governance", "0024_trace_context",
    "0025_audit_coverage", "0026_notifications",
  ] },
  d1: { quotas: "0026_quotas", release: [
    "0001_framework", "0002_workflow_signal_buffering", "0003_job_partition_head_index", "0004_lease_records",
    "0005_job_scope_key", "0006_schema_version", "0007_schedule_failure_count", "0008_workflow_signal_scope",
    "0009_durable_execution_authority", "0010_remaining_framework_tables", "0011_quarantine_and_retention", "0012_assertion_retention",
    "0013_workflow_children", "0014_indexes_and_retention", "0015_dispatch_indexes", "0016_audit_chain",
    "0017_tenant_fairness", "0018_audit_reason", "0019_approvals", "0020_machine_identity",
    "0021_webhooks", "0022_data_governance", "0023_trace_context", "0024_audit_coverage",
    "0025_notifications",
  ] },
})
