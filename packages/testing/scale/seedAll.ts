import { bucket, seedTable, type SeedDialect } from "./seed.js"
import type { scaleSizes } from "./scenarios.js"

const DAY = 86_400
const RECENT = (i: string) => `-(${i} % ${10 * DAY})`
const OLD = (i: string) => `-(${60 * DAY} + (${i} % ${DAY}))`

/** Table and column names that differ between the databases. */
export interface SeedNames {
  readonly jobs: string
  readonly schedules: string
  readonly workflows: string
  readonly workflowUpdatedAt: string
  readonly audit: string
  readonly outboxEvents: string
  readonly items: string
  readonly sealed: string
  readonly docs: string
  /** The delivery-record tables; MySQL keeps both in one, so the second is `null` and the first holds both kinds. */
  readonly outboxRecords: string
  readonly inboxRecords: string | null
  readonly approvals: string
  readonly webhookDeliveries: string
  readonly notifications: string
  readonly quotaWindows: string
  readonly quotaReceipts: string
}

/**
 * Seeds the production shape of each table: nearly every row finished and recent, a small share old enough to prune, a small share
 * due or failed. The planner then has a real choice, and a query that does not use its index reads a large part of the table.
 * Delivery records are written as the state fields the generated columns and expression indexes read; the stores decode them
 * with their own validation, so a record that does not decode fails its scenario.
 */
export async function seedScaleTables(d: SeedDialect, names: SeedNames, sizes: ReturnType<typeof scaleSizes>): Promise<void> {
  const i = "i"
  // approvals: 1% pending, 1% approved, the rest applied; 1.5% closed long ago.
  const nowMs = Date.now()
  const created = `(${nowMs} - ${bucket(i, 200, [[3, `${60 * DAY * 1000}`]], `(${i} % ${DAY}) * 1000`)})`
  const open = `(${i} % 100) < 2`
  await seedTable(d, names.approvals, sizes.jobs / 2, {
    id: d.cat("'apr-'", d.pad(i, 9)), tenant_id: d.cat("'t'", `(${i} % 10)`), status: bucket(i, 100, [[1, "'pending'"], [2, "'approved'"]], "'applied'"),
    revision: "1", definition_version: "1", required_approvals: "1", resource_type: "'order'", resource_id: d.cat("'r'", `(${i} % 1000)`),
    created_at_ms: created, expires_at_ms: `(${created} + ${DAY * 1000})`, closed_at_ms: `(CASE WHEN ${open} THEN NULL ELSE ${created} END)`,
  })
  // jobs: 0.5% due, 0.5% later, 0.5% failed, 1.5% finished long ago, the rest finished in the last ten days.
  const jobBucket = (due: string, later: string, failed: string, old: string, recent: string) => bucket(i, 200, [[1, due], [2, later], [3, failed], [6, old]], recent)
  await seedTable(d, names.jobs, sizes.jobs, {
    id: d.cat("'job-'", d.pad(i, 9)), scope: "'tenant'", tenant_id: d.cat("'t'", `(${i} % 10)`), payload: d.json("'{}'"), priority: `(${i} % 5)`,
    idempotency_key: d.cat("'k'", i), idempotency_scope: "'scale'", fingerprint: "'f'",
    status: jobBucket("'pending'", "'pending'", "'failed'", "'succeeded'", "'succeeded'"),
    run_at: d.ts(jobBucket(`-(3600 + (${i} % 1000))`, `${DAY}`, RECENT(i), OLD(i), RECENT(i))),
    created_at: d.ts(RECENT(i)),
    completed_at: jobBucket("NULL", "NULL", d.ts(RECENT(i)), d.ts(OLD(i)), d.ts(RECENT(i))),
  })
  // schedules: 1% due, the rest later.
  await seedTable(d, names.schedules, sizes.schedules, {
    id: d.cat("'sch-'", d.pad(i, 9)), scope: "'platform'", payload: d.json("'{}'"), cron_expression: "'* * * * *'", timezone: "'UTC'", overlap_policy: "'skip'", misfire_policy: "'skip'",
    next_run_at: d.ts(bucket(i, 100, [[1, `-(60 + (${i} % 600))`]], `${DAY} + (${i} % ${30 * DAY})`)),
  })
  // workflows: 1% failed, 3% finished long ago, the rest finished in the last ten days.
  await seedTable(d, names.workflows, sizes.workflows, {
    id: d.cat("'wf-'", d.pad(i, 9)), workflow_type: d.cat("'type'", `(${i} % 20)`), workflow_version: "1", execution_scope: d.json("'{}'"), current_step: "'end'", variables: d.json("'{}'"),
    status: bucket(i, 100, [[1, "'failed'"]], "'succeeded'"),
    [names.workflowUpdatedAt]: d.ts(bucket(i, 100, [[1, RECENT(i)], [4, OLD(i)]], RECENT(i))),
  })
  // delivery records: 2% due, 1% retrying later, 2% finished long ago, the rest finished recently.
  const nextAttempt = d.iso(`(CASE WHEN (${i} % 100) < 2 THEN -(300 + (${i} % 600)) ELSE ${DAY} END)`)
  const record = (state: string, finishedField: string, finished: string) => d.json(d.cat(`'{"state":"'`, state, `'","nextAttemptAt":"'`, nextAttempt, `'","${finishedField}":"'`, d.iso(finished), `'"}'`))
  const deliveryRows = (kind: "outbox" | "inbox" | "both", table: string, keyPrefix: string) => {
    const finishedState = kind === "outbox" ? "'published'" : kind === "inbox" ? "'processed'" : `(CASE WHEN (${i} % 2) = 0 THEN 'published' ELSE 'processed' END)`
    const state = bucket(i, 100, [[2, "'pending'"], [3, "'retry_scheduled'"]], finishedState)
    const finished = bucket(i, 100, [[3, RECENT(i)], [5, OLD(i)]], RECENT(i))
    const field = kind === "inbox" ? "processedAt" : "publishedAt"
    const body = kind === "both"
      ? d.json(d.cat(`'{"state":"'`, state, `'","nextAttemptAt":"'`, nextAttempt, `'","publishedAt":"'`, d.iso(finished), `'","processedAt":"'`, d.iso(finished), `'"}'`))
      : record(state, field, finished)
    return seedTable(d, table, sizes.records, { record_key: d.cat(`'${keyPrefix}'`, d.pad(i, 9)), record: body })
  }
  if (names.inboxRecords === null) await deliveryRows("both", names.outboxRecords, "scope:msg-")
  else { await deliveryRows("outbox", names.outboxRecords, "scope:msg-"); await deliveryRows("inbox", names.inboxRecords, "scope:consumer:msg-") }
  // webhook deliveries: twenty endpoints of one tenant in a hundred, 1.5% finished long ago and due for pruning.
  await seedTable(d, names.webhookDeliveries, sizes.records, {
    id: d.cat("'whd_'", d.pad(i, 9)), tenant_id: bucket(i, 100, [[10, "'t1'"]], "'t2'"), endpoint_id: d.cat("'whe_'", d.pad(`(${i} % 20)`, 2)), event_id: d.pad(i, 9),
    event_type: "'order.created'", body: "'{}'", status: "'succeeded'", attempts: "1", generation: "1", history: "'[]'",
    created_at: "'2030-01-01T00:00:00.000Z'", updated_at: bucket(i, 200, [[3, "'2020-01-01T00:00:00.000Z'"]], "'2030-01-01T00:00:00.000Z'"),
  })
  // notifications: one recipient holds a tenth, all of them unread, so the bounded count has far more to count than its limit; 1.5% expired.
  await seedTable(d, names.notifications, sizes.records, {
    id: d.cat("'ntf_'", d.pad(i, 9)), scope_id: "'fscope:v1:tenant:t1'", tenant_id: "'t1'", recipient_id: bucket(i, 10, [[1, "'u1'"]], d.cat("'u-'", `(${i} % 1000)`)), type: "'order.shipped'", payload_version: "1", payload: "'{}'",
    dedupe_key: d.pad(i, 9), folder: "'inbox'", unread: bucket(i, 10, [[1, "1"]], "0"), created_at: "'2030-01-01T00:00:00.000Z'",
    expires_at: bucket(i, 200, [[3, "'2020-01-01T00:00:00.000Z'"]], "'2999-01-01T00:00:00.000Z'"),
  })
  // quotas: 2% of the counters and receipts are in a finished window.
  const quotaRow = { scope_id: "'fscope:v1:tenant:t1'", used: "1", reset_at_ms: bucket(i, 100, [[2, i]], "9000000000000000") }
  await seedTable(d, names.quotaWindows, sizes.records, { bucket: d.cat("'b-'", d.pad(i, 9)), quota_key: "'exports'", ...quotaRow })
  await seedTable(d, names.quotaReceipts, sizes.records, { receipt_key: d.cat("'k-'", d.pad(i, 9)), bucket: d.cat("'b-'", d.pad(i, 9)), amount: "1", quota_limit: "5", released: "0", ...quotaRow })
  await seedTable(d, names.audit, sizes.audit, {
    id: d.cat("'aud-'", d.pad(i, 9)), action: "'update'", resource_type: "'item'", resource_id: d.cat("'r'", i), actor_id: "'a'", actor_type: "'user'",
    created_at: d.ts(bucket(i, 100, [[2, OLD(i)]], RECENT(i))),
  })
  await seedTable(d, names.outboxEvents, sizes.outboxEvents, {
    id: d.cat("'ev-'", d.pad(i, 9)), idempotency_scope: "'scale'", idempotency_key: d.cat("'k'", i), event_fingerprint: "'f'", event_type: "'created'", event_version: "1",
    aggregate_type: "'item'", aggregate_id: d.cat("'r'", i), payload: d.json("'{}'"),
    occurred_at: d.ts(bucket(i, 100, [[2, OLD(i)]], RECENT(i))),
    created_at: d.ts(bucket(i, 100, [[2, OLD(i)]], RECENT(i))),
  })
  await seedTable(d, names.sealed, sizes.items, { id: d.cat("'z-'", d.pad(i, 9)), tenant_id: "'t1'", secret: "'x'", secret_index: d.cat("'x-'", d.pad(i, 9)) })
  await seedTable(d, names.items, sizes.items, { id: d.cat("'it-'", d.pad(i, 9)), grp: d.cat("'g'", `(${i} % 100)`), seq: i, name: d.cat("'nm'", d.pad(i, 8)) })
  await seedTable(d, names.docs, sizes.docs, {
    id: d.cat("'d-'", d.pad(i, 9)), tenant_id: d.cat("'t'", `(${i} % 10)`), title: d.cat("'word'", d.pad(`(${i} % 1000)`, 4), "' title'"), body: d.cat("'lorem ipsum word'", d.pad(`((${i} * 7) % 1000)`, 4)),
  })
}

/** The due jobs of the fairness scenarios: one tenant with a large backlog and thousands of tenants with one job each, older than the rows seeded above. */
export const FAIR_HUGE_JOBS = 20_000
export const FAIR_SMALL_TENANTS = 3_000

/** Seeded by the fairness scenarios themselves, after the plain claim scenarios, so their open backlog does not change what those read. */
export async function seedFairnessRows(d: SeedDialect, jobs: string, attempts = "attempts"): Promise<void> {
  const rows = async (prefix: string, tenant: string, count: number) => seedTable(d, jobs, count, {
    id: d.cat(`'${prefix}'`, d.pad("i", 9)), scope: "'tenant'", tenant_id: tenant, payload: d.json("'{}'"), priority: "0",
    idempotency_key: d.cat(`'${prefix}k'`, "i"), idempotency_scope: "'scale-fair'", fingerprint: "'f'", status: "'pending'", [attempts]: "0", max_attempts: "3",
    run_at: d.ts("-(7200 + (i % 1000))"), next_attempt_at: d.ts("-(7200 + (i % 1000))"), created_at: d.ts("-7200"),
  })
  await rows("fair-huge-", "'huge'", FAIR_HUGE_JOBS)
  await rows("fair-small-", d.cat("'s'", d.pad("i", 6)), FAIR_SMALL_TENANTS)
}

/** The scheduled backlog of the fairness scenarios: tenants whose jobs are nearly all scheduled for later, and three that also have one due job each. */
export const LATER_TENANTS = 20
export const LATER_JOBS = 20_000
export const LATER_DUE_JOBS = 3

export async function seedScheduledRows(d: SeedDialect, jobs: string, attempts = "attempts"): Promise<void> {
  const rows = async (prefix: string, count: number, tenant: string, priority: string, at: string) => seedTable(d, jobs, count, {
    id: d.cat(`'${prefix}'`, d.pad("i", 9)), scope: "'tenant'", tenant_id: tenant, payload: d.json("'{}'"), priority,
    idempotency_key: d.cat(`'${prefix}k'`, "i"), idempotency_scope: "'scale-later'", fingerprint: "'f'", status: "'pending'", [attempts]: "0", max_attempts: "3",
    run_at: d.ts(at), next_attempt_at: d.ts(at), created_at: d.ts("-7200"),
  })
  // Scheduled ahead at the priority that sorts first; the due jobs sit behind them at priority 5, older than every other row of the suite.
  await rows("later-", LATER_JOBS, d.cat("'later-'", d.pad(`(i % ${LATER_TENANTS})`, 2)), "0", "86400 + (i % 1000)")
  await rows("later-due-", LATER_DUE_JOBS, d.cat("'later-'", d.pad("i", 2)), "5", "-(60 * 86400)")
}
