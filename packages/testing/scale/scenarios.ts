import { APPROVAL_ENTITY, approvalRetentionPrune } from "@xonava/core/approval"
import { defineEntity } from "@xonava/core/entity"
import type { AuditRecord } from "@xonava/core/events"
import type { NotificationStore } from "@xonava/core/notifications"
import type { QuotaPort, QuotaRetentionPort } from "@xonava/core/quota"
import { checkCommand, supportsSemanticAtomicBatch, type EntityDescriptor, type PersistenceProvider } from "@xonava/core/persistence"
import { Predicate } from "@xonava/core/domain"
import type { SearchPort } from "@xonava/core/query"
import { CRUD } from "../../adapters/src/http/crud.js"
import { allowAllAbacBundle, allowAllModuleFacts, canonicalRequestNormalization, trustedSession } from "../../adapters/src/http/__tests__/canonicalRequest.js"
import { cursorIntegrity } from "../../adapters/src/http/__tests__/publicReadFixture.js"
import type { ScaleScenario } from "./scaleSuite.js"
import { sealedScenarios } from "./sealed.js"
import { membershipScenarios } from "./membership.js"

/** A record for the audit chain scenarios: new, so a prune of old records never takes it. */
export function scaleAuditRecord(index: number): AuditRecord {
  return { id: `chain-${Date.now()}-${index}`, occurredAt: new Date(), action: "update", resourceType: "item", resourceId: `r${index}`, actor: { id: "scale", kind: "human", authentication: { kind: "anonymous" } } as AuditRecord["actor"], tenantId: "t1", oldValue: { n: index }, newValue: { n: index + 1 } }
}

/** The paged entity of the scale suite: `id`, a group of about 1000 rows, a seq, and a unique text name. */
export type ScaleItem = { id: string; grp: string; seq: number; name: string }
export const SCALE_ITEM = "scaleItem"
export const scaleItemDescriptor: EntityDescriptor<ScaleItem> = {
  name: SCALE_ITEM, primaryKey: "id",
  fields: { id: { type: "string" }, grp: { type: "string" }, seq: { type: "number" }, name: { type: "string" } },
}

const DAY = 86_400_000
/** The row counts of a seed, from `FRAMEWORK_SCALE_ROWS` (the size of the biggest tables; default 100000). */
export function scaleSizes(env: NodeJS.ProcessEnv = process.env) {
  const base = Math.max(10_000, Number(env.FRAMEWORK_SCALE_ROWS ?? "100000") || 100_000)
  return { jobs: base, items: base, audit: base, outboxEvents: base / 2, workflows: base / 2, records: base / 2, docs: base / 2, schedules: base / 5 } as const
}

function itemHandlers(provider: () => PersistenceProvider, pagination: Record<string, unknown>, listDefaults: { sortColumn: string }, cursor: boolean) {
  const moduleKey = "scale.items"
  return CRUD(defineEntity<ScaleItem, never, never>({
    moduleKey, entity: scaleItemDescriptor, entityScope: { kind: "platform", acknowledged: true }, policy: { skipCapabilityCheck: true },
    ...(cursor ? { pagination: { strategy: "cursor", uniqueFields: ["id"] } } : {}), cache: false, audit: false, routes: { create: false, update: false, delete: false }, listDefaults,
    filterableColumns: ["grp", "name"], sortableColumns: ["id", "seq", "name"], searchableColumns: ["name"],
  } as never), {
    adapterDeps: { assertValidCsrf: () => undefined, resolveModuleAuthorizationFacts: allowAllModuleFacts, resolveAbacBundle: ({ moduleKey: key }: { moduleKey: string }) => allowAllAbacBundle(key) },
    requestNormalization: canonicalRequestNormalization(trustedSession({ kind: "platform", platformKey: "test" }), moduleKey),
    scope: { scope: "platform" } as const,
    createPersistence: () => provider(),
    getCacheAdapter: () => Promise.reject(new Error("cache is disabled")),
    ...(cursor ? { cursorIntegrity } : { pagination }),
  } as never)
}

const filters = (conditions: ReadonlyArray<{ field: string; operator: string; value: string }>) => `filters=${encodeURIComponent(JSON.stringify({ logic: "AND", conditions }))}`
const group = (name: string) => filters([{ field: "grp", operator: "eq", value: name }])
const search = (text: string) => `filters=${encodeURIComponent(JSON.stringify({ search: text }))}`

/** What the scenarios call: the real stores of one database, built over the recording client. Only the methods used are typed. */
export interface ScaleStores {
  provider(): PersistenceProvider
  /** A provider with the approval entities registered. */
  approvals(): PersistenceProvider
  jobs: { queueStats(args: unknown): Promise<unknown>; claimDue(args: unknown): Promise<unknown>; list(args: unknown): Promise<unknown>; prune(request: unknown): Promise<unknown> }
  schedules: { claimDueSchedules(args: unknown): Promise<unknown> }
  workflows: { queueStats(args: unknown): Promise<unknown>; list(args: unknown): Promise<unknown>; pruneInstances(request: unknown): Promise<unknown> }
  outbox: { listDue(args: unknown): Promise<unknown>; prune(request: unknown): Promise<unknown> }
  inbox: { listDue(args: unknown): Promise<unknown>; prune(request: unknown): Promise<unknown> }
  auditRetention: { prune(request: unknown): Promise<unknown> }
  /** The tamper-evident audit chain: `seal` writes sealed records through the real sink, `link` is the chainer, `prune` the chain-aware retention. */
  auditChain: { seal(count: number): Promise<void>; link(): Promise<unknown>; prune(request: unknown): Promise<unknown>; inline(count: number): Promise<void> }
  outboxTableRetention: { prune(request: unknown): Promise<unknown> }
  fullText: SearchPort
  webhooks: { listDeliveries(tenantId: string, query: { endpointId: string; limit: number; after?: string }): Promise<unknown>; pruneDeliveries(before: string, limit: number): Promise<unknown> }
  notifications: NotificationStore
  quota: Required<QuotaPort> & QuotaRetentionPort
  /** Adds the backlog of the fairness scenarios (once) and analyses the jobs table. */
  seedFairness(): Promise<void>
  /** Adds the mostly scheduled backlog (once) and analyses the jobs table. */
  seedScheduled(): Promise<void>
}

/**
 * The hot queries the 0.9 workstreams fixed, one scenario each. `rowsReadBudget` is what a bounded read costs on D1 with generous
 * slack; every seeded table holds at least ten thousand rows, so a scan of one would exceed any of them.
 */
export function buildScenarios(stores: ScaleStores, gaps: Readonly<Record<string, string>> = {}): ScaleScenario[] {
  const approvals = () => stores.approvals().repository(APPROVAL_ENTITY)
  const items = (pagination: Record<string, unknown>, sortColumn = "seq", cursor = false) => itemHandlers(() => stores.provider(), pagination, { sortColumn }, cursor)
  const get = async (handlers: ReturnType<typeof items>, query: string, expectStatus = 200) => {
    const response = await handlers.list(new Request(`https://example.test/items?${query}`))
    if (response.status !== expectStatus) throw new Error(`list ${query} answered ${response.status}: ${await response.text()}`)
    return response
  }
  const now = () => new Date()
  const tenant = { scope: "tenant" as const, tenantId: "t1", actorId: "scale" }
  const recipient = { scopeId: "fscope:v1:tenant:t1", tenantId: "t1", recipientId: "u1" }
  const itemsTable = /scale_items/i
  const scenarios: ScaleScenario[] = [
    { name: "list page, total none: one page read, no count", touches: itemsTable, rowsReadBudget: 300, run: () => get(items({ total: "none" }), `${group("g7")}&page=1&pageSize=25`) },
    { name: "list page, total bounded: a probe capped at totalCap and the page", touches: itemsTable, rowsReadBudget: 600, run: () => get(items({ total: "bounded", totalCap: 100 }), `${group("g7")}&page=2&pageSize=25`) },
    { name: "list page, total exact: an index count of the filtered group and the page", touches: itemsTable, rowsReadBudget: 3000, allowIndexWalk: true, run: () => get(items({ total: "exact" }), `${group("g7")}&page=1&pageSize=25`) },
    { name: "semantic batch check: one row by primary key, locked until commit", touches: itemsTable, rowsReadBudget: 50, run: async () => {
      const provider = stores.provider()
      if (!supportsSemanticAtomicBatch(provider)) throw new Error("expected a semantic batch provider")
      await provider.executeSemanticAtomicBatch([checkCommand({ entity: scaleItemDescriptor, id: "it-000000042", condition: Predicate.eq("grp", "g42") })])
    } },
    { name: "offset page", touches: itemsTable, rowsReadBudget: 1200, run: () => get(items({ total: "none", maxOffset: 1000 }), `page=3&pageSize=25`) },
    { name: "offset page beyond maxOffset: refused before any statement", touches: null, rowsReadBudget: 0, run: () => get(items({ total: "none", maxOffset: 1000 }), `page=102&pageSize=10`, 400) },
    { name: "cursor page on a text primary key, first and next", touches: itemsTable, rowsReadBudget: 600, run: async () => {
      const handlers = items({}, "id", true)
      const first = await (await get(handlers, "limit=25")).json() as { pageInfo: { endCursor?: string } }
      await get(handlers, `limit=25&cursor=${encodeURIComponent(first.pageInfo.endCursor ?? "")}`)
    } },
    { name: "bulk export: cursor pages of 100 rows through the list route, first and next", touches: itemsTable, rowsReadBudget: 1200, run: async () => {
      const handlers = items({}, "id", true)
      const first = await (await get(handlers, "limit=100")).json() as { pageInfo: { endCursor?: string } }
      await get(handlers, `limit=100&cursor=${encodeURIComponent(first.pageInfo.endCursor ?? "")}`)
    } },
    { name: "prefix search on the list", touches: itemsTable, rowsReadBudget: 600, run: () => get(items({ total: "bounded", totalCap: 100 }), `${search("nm0004200")}&pageSize=25`) },
    { name: "full-text search", touches: /scale_docs/i, rowsReadBudget: 2000, run: () => stores.fullText.search({ scope: { kind: "tenant", tenantId: "t1" }, text: "word0042", fields: ["title", "body"], limit: 20, consistency: "strong" }) },
    { name: "job claim", touches: /\bjobs\b/i, rowsReadBudget: 600, run: () => stores.jobs.claimDue({ limit: 10, workerId: "scale-worker", leaseDurationMs: 60_000, requester: { scope: "system" }, now: now() }) },
    // collectQueueMetrics, at its default limit: each status is one range of an index, stopping at the limit.
    { name: "job queue statistics", touches: /\bjobs\b/i, rowsReadBudget: 3000, run: () => stores.jobs.queueStats({ requester: { scope: "system" }, limit: 1000, now: now() }) },
    { name: "workflow queue statistics", touches: /workflows/i, rowsReadBudget: 4000, run: () => stores.workflows.queueStats({ limit: 1000 }) },
    { name: "job admin list by status", touches: /\bjobs\b/i, rowsReadBudget: 600, run: () => stores.jobs.list({ requester: tenant, status: "failed", limit: 50 }) },
    { name: "job admin list, newest first", touches: /\bjobs\b/i, rowsReadBudget: 600, run: () => stores.jobs.list({ requester: tenant, limit: 50 }) },
    { name: "job retention prune", touches: /\bjobs\b/i, rowsReadBudget: 600, run: () => stores.jobs.prune({ completedTtlMs: 30 * DAY, limit: 50 }) },
    { name: "schedule claim", touches: /\bschedules\b/i, rowsReadBudget: 600, run: () => stores.schedules.claimDueSchedules({ workerId: "scale-worker", limit: 10, leaseDurationMs: 60_000, now: now() }) },
    { name: "workflow admin list by status", touches: /workflows/i, rowsReadBudget: 600, run: () => stores.workflows.list({ status: "failed", limit: 50 }) },
    { name: "workflow instance prune", touches: /workflows/i, rowsReadBudget: 4000, run: () => stores.workflows.pruneInstances({ olderThanMs: 30 * DAY, limit: 50 }) },
    { name: "webhook deliveries of one endpoint, first and next page", touches: /webhook_deliveries/i, rowsReadBudget: 600, run: async () => {
      await stores.webhooks.listDeliveries("t1", { endpointId: "whe_01", limit: 50 })
      await stores.webhooks.listDeliveries("t1", { endpointId: "whe_01", limit: 50, after: "whd_000000021" })
    } },
    { name: "notification inbox, first, next and unread page", touches: /framework_notifications/i, rowsReadBudget: 600, run: async () => {
      await stores.notifications.list(recipient, { folder: "inbox", unreadOnly: false, limit: 51 })
      await stores.notifications.list(recipient, { folder: "inbox", unreadOnly: false, limit: 51, before: "ntf_000000500" })
      await stores.notifications.list(recipient, { folder: "inbox", unreadOnly: true, limit: 51 })
    } },
    { name: "notification unread count, over its limit", touches: /framework_notifications/i, rowsReadBudget: 300, run: () => stores.notifications.countUnread(recipient, 100) },
    { name: "notification mark all read, one step", touches: /framework_notifications/i, rowsReadBudget: 6000, run: () => stores.notifications.markReadUpTo(recipient, "ntf_999999999", "2030-01-02T00:00:00.000Z", 500) },
    { name: "notification prune", touches: /framework_notifications/i, rowsReadBudget: 4000, run: () => stores.notifications.prune("2021-01-01T00:00:00.000Z", 50) },
    { name: "quota consume, repeat, refuse, inspect and give back", touches: /quota_(windows|receipts)/i, rowsReadBudget: 200, run: async () => {
      const usage = { quotaKey: "scale", subject: { scope: { kind: "tenant", tenantId: "t1" } }, limit: 5, windowMs: 1e15 } as const
      const idempotencyKey = `scale-${Date.now()}-${Math.random()}`
      await stores.quota.consume({ ...usage, amount: 1, idempotencyKey })
      await stores.quota.consume({ ...usage, amount: 1, idempotencyKey })
      await stores.quota.consume({ ...usage, amount: 6 })
      await stores.quota.inspect(usage)
      await stores.quota.release({ quotaKey: usage.quotaKey, subject: usage.subject, idempotencyKey })
    } },
    { name: "quota prune", touches: /quota_(windows|receipts)/i, rowsReadBudget: 4000, run: () => stores.quota.prune({ olderThanMs: 0, limit: 50 }) },
    { name: "webhook delivery prune", touches: /webhook_deliveries/i, rowsReadBudget: 4000, run: () => stores.webhooks.pruneDeliveries("2021-01-01T00:00:00.000Z", 50) },
    { name: "outbox delivery due discovery", touches: /outbox_delivery_records|atomic_records/i, rowsReadBudget: 600, run: () => stores.outbox.listDue({ limit: 10, now: now() }) },
    { name: "inbox due discovery", touches: /inbox_records|atomic_records/i, rowsReadBudget: 600, run: () => stores.inbox.listDue({ limit: 10, now: now() }) },
    { name: "outbox delivery prune", touches: /outbox_delivery_records|atomic_records/i, rowsReadBudget: 4000, run: () => stores.outbox.prune({ publishedTtlMs: 30 * DAY, limit: 50 }) },
    { name: "inbox prune", touches: /inbox_records|atomic_records/i, rowsReadBudget: 4000, run: () => stores.inbox.prune({ processedTtlMs: 30 * DAY, limit: 50 }) },
    { name: "approval list by tenant and state", touches: /approval_proposals/i, rowsReadBudget: 3000, run: () => approvals().findMany({ filter: Predicate.and(Predicate.eq("tenantId", "t1"), Predicate.eq("status", "applied"), Predicate.gt("expiresAtMs", Date.now())), sort: [{ field: "createdAtMs", direction: "desc" }], pagination: { kind: "offset", page: 1, pageSize: 25 } }) },
    { name: "approval list by resource", touches: /approval_proposals/i, rowsReadBudget: 600, run: () => approvals().findMany({ filter: Predicate.and(Predicate.eq("tenantId", "t1"), Predicate.eq("resourceType", "order"), Predicate.eq("resourceId", "r1")), sort: [{ field: "createdAtMs", direction: "desc" }], pagination: { kind: "offset", page: 1, pageSize: 25 } }) },
    { name: "approval retention prune", touches: /approval_/i, rowsReadBudget: 4000, run: () => approvalRetentionPrune(stores.approvals(), { olderThanMs: 30 * DAY }).run(50) },
    { name: "audit prune", touches: /audit/i, rowsReadBudget: 4000, run: () => stores.auditRetention.prune({ olderThanMs: 30 * DAY, limit: 50 }) },
    { name: "audit chain link: pending scopes, the oldest unlinked records, the chain head and the link updates", touches: /audit/i, rowsReadBudget: 600, run: async () => { await stores.auditChain.seal(5); await stores.auditChain.link() } },
    { name: "audit link in the transaction: the head lock or read, the pending rows and the link updates", touches: /audit/i, rowsReadBudget: 600, run: () => stores.auditChain.inline(5) },
    { name: "audit chain prune: the leading prefix of each chain and the unprotected expired records", touches: /audit/i, rowsReadBudget: 4000, run: () => stores.auditChain.prune({ olderThanMs: 30 * DAY, limit: 50 }) },
    { name: "outbox table prune", touches: /outbox/i, rowsReadBudget: 4000, run: () => stores.outboxTableRetention.prune({ olderThanMs: 30 * DAY, limit: 50 }) },
  ]
  scenarios.push(...sealedScenarios(() => stores.provider()))
  scenarios.push(...membershipScenarios(() => stores.provider()))
  // Last, because their backlog stays. A system requester's claim walks the tenants: 10 slots, so 10 tenants of the 3001 with work are offered a share.
  const fairClaim = async (workerId: string, fairness: { maxRunningPerTenant?: number }, turns: number) => {
    await stores.seedFairness()
    for (let turn = 0; turn < turns; turn += 1) {
      const claimed = await stores.jobs.claimDue({ limit: 10, workerId, leaseDurationMs: 60_000, requester: { scope: "system" }, now: now(), fairness: { reach: "all-tenants", ...fairness } }) as readonly unknown[]
      if (claimed.length !== 10) throw new Error(`the fair claim took ${claimed.length} of 10 slots`)
    }
  }
  // Claimed by a clock 30 days back, so that every job of the suite but the few older ones counts as scheduled for later: the walk may cost the
  // tenants with open jobs, never the jobs themselves.
  const scheduledClaim = async (workerId: string, expected: number) => {
    await stores.seedScheduled()
    const claimed = await stores.jobs.claimDue({ limit: 10, workerId, leaseDurationMs: 60_000, requester: { scope: "system" }, now: new Date(now().getTime() - 30 * DAY), fairness: { reach: "all-tenants" } }) as readonly unknown[]
    if (claimed.length !== expected) throw new Error(`the fair claim took ${claimed.length} jobs, expected ${expected}`)
  }
  scenarios.push(
    { name: "fair job claim: a large scheduled backlog with a few jobs due", touches: /\bjobs\b/i, rowsReadBudget: 1500, run: () => scheduledClaim("fair-later-due", 3) },
    { name: "fair job claim: an idle poll over a large scheduled backlog", touches: /\bjobs\b/i, rowsReadBudget: 500, run: () => scheduledClaim("fair-later-idle", 0) },
    { name: "fair job claim: a huge tenant among thousands of small ones", touches: /\bjobs\b/i, rowsReadBudget: 1500, run: () => fairClaim("fair-worker", {}, 1) },
    { name: "fair job claim from the middle of the ring, with a running limit per tenant", touches: /\bjobs\b/i, rowsReadBudget: 4500, run: () => fairClaim("fair-capped", { maxRunningPerTenant: 5 }, 3) },
    // Over 3,000 tenants with open jobs and, by this clock, nothing due: the walk costs a few index entries per tenant, however many jobs they hold.
    { name: "fair job claim: an idle poll over thousands of tenants with open jobs", touches: /\bjobs\b/i, rowsReadBudget: 20_000, run: () => scheduledClaim("fair-wide-idle", 0) },
  )
  return scenarios.map((scenario) => { const gap = gaps[scenario.name]; return gap === undefined ? scenario : { ...scenario, knownGap: gap } })
}
