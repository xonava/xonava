/**
 * No shipped migration creates a table that no shipped store uses. The proof runs on the real database: for every table the migrations
 * create, a call of a store that `@xonava/adapters` exports works, and fails naming that table once only that table is out of the way.
 * A new table without an entry fails the test.
 */
import { expect, it } from "vitest"
import { APPROVAL_DECISION_ENTITY } from "@xonava/core/approval"
import { encodeExecutionScopeId, Predicate } from "@xonava/core/domain"
import type { NotificationStore } from "@xonava/core/notifications"
import type { GovernanceRequestStore, SubjectKeyStore } from "@xonava/core/governance"
import { newLegalHold } from "@xonava/core/governance"
import { API_KEY_ENTITY, createMachineIdentityStore, MACHINE_IDENTITY_CLAIM_ENTITY, SERVICE_ACCOUNT_ENTITY } from "@xonava/core/machine-identity"
import type { TemporalHistoryStore } from "@xonava/core/temporal"
import { readShippedMigrations } from "../../fixtures/domainFiles.js"
import type { GovernancePruneHarness } from "./governancePrunes.js"

type Use = () => Promise<unknown>
export interface TableUseStores {
  readonly requests: GovernanceRequestStore
  readonly keys: SubjectKeyStore
  readonly notifications: NotificationStore
  readonly temporal: TemporalHistoryStore
  /** Calls of the stores whose shape differs per database, by table name. */
  readonly own: Readonly<Record<string, Use>>
}

const AT = new Date("2026-01-02T03:04:05.000Z")

export function registerTableUseTests(harness: () => GovernancePruneHarness, stores: () => TableUseStores): void {
  const uses = (): Record<string, Use> => {
    const { dialect, db, tables, prunes, webhooks, persistence, holds, scrubber } = harness()
    const { requests, keys, notifications, temporal, own } = stores()
    const d1 = dialect === "d1"
    const mysql = dialect === "mysql"
    const named = (name: string) => (d1 ? `framework_${name}` : name)
    const scopeId = encodeExecutionScopeId({ kind: "tenant", tenantId: "t1" })
    const resource = { scopeId, entityType: "order", entityId: "o1" }
    const owner = { scopeId, tenantId: "t1", recipientId: "u1" }
    const identity = createMachineIdentityStore(persistence as never)
    const find = (entity: typeof API_KEY_ENTITY | typeof SERVICE_ACCOUNT_ENTITY | typeof MACHINE_IDENTITY_CLAIM_ENTITY, field: string) => () => identity.find(entity as never, Predicate.eq(field as never, "x" as never), 1)
    let made = 0
    const placeHold = () => holds.place(newLegalHold({ tenantId: "held", target: { kind: "tenant" }, reason: "case 1", actorId: "u1" }, 0, { id: `hold-use-${++made}`, at: AT }))
    return {
      xonava_schema_version: () => scrubber.scrub({ tenantId: "t1", resources: [], terms: ["nobody"] }),
      [named("governance_holds")]: placeHold,
      ...(d1 ? {} : { governance_gate: placeHold }),
      [named("governance_requests")]: () => requests.get("t1", "r1"),
      [named("governance_subject_keys")]: () => keys.get("t1", "customer", "c1"),
      [mysql ? "audit" : "audit_records"]: prunes.audit,
      [mysql ? "idempotency" : "idempotency_receipts"]: prunes.idempotency,
      [mysql ? "outbox" : "outbox_events"]: prunes.outboxTable,
      [mysql ? "atomic_records" : named("inbox_records")]: prunes.inbox,
      jobs: prunes.jobs,
      // The job prune deletes the attempts of each job it removes.
      job_executions: async () => {
        const id = `job-use-${++made}`
        await (db as { insert(table: unknown): { values(row: object): PromiseLike<unknown> } }).insert(tables.jobs).values({ id, jobType: "work", jobVersion: 1, tenantId: "t1", scope: "tenant", payload: d1 ? "{}" : {}, status: "succeeded", runAt: AT, idempotencyScope: scopeId, fingerprint: id, completedAt: AT, createdAt: AT })
        return prunes.jobs()
      },
      job_progress: prunes.jobProgress,
      [named("workflows")]: prunes.workflowInstances,
      [named("workflow_signals")]: prunes.workflowSignals,
      [named("temporal_heads")]: () => temporal.append({ ...resource, entityId: `o${++made}`, occurredAt: AT, kind: "created", state: {} }),
      [named("temporal_revisions")]: () => temporal.revisions(resource, { afterRevision: 0, asOf: AT, limit: 1 }),
      [named("temporal_snapshots")]: () => temporal.latestSnapshot(resource, AT),
      [named("sequences")]: prunes.sequence,
      [named("quota_windows")]: prunes.quota,
      [named("quota_receipts")]: prunes.quotaReceipts,
      approval_proposals: prunes.approvals,
      approval_decisions: () => (persistence as never as { repository(entity: unknown): { findMany(query: object): Promise<unknown> } }).repository(APPROVAL_DECISION_ENTITY).findMany({ filter: Predicate.eq("tenantId", "t1"), sort: [{ field: "id", direction: "asc" }], pagination: { kind: "offset", page: 1, pageSize: 1 } }),
      service_accounts: find(SERVICE_ACCOUNT_ENTITY, "id"),
      api_keys: find(API_KEY_ENTITY, "id"),
      machine_identity_claims: find(MACHINE_IDENTITY_CLAIM_ENTITY, "id"),
      webhook_endpoints: () => webhooks.getEndpoint("t1", "whe_1"),
      webhook_deliveries: () => webhooks.getDelivery("t1", "whd_1"),
      framework_notifications: () => notifications.countUnread(owner, 1),
      framework_notification_preferences: () => notifications.preferences(owner),
      ...own,
    }
  }

  it("a shipped store uses every table the shipped migrations create, and no other", async () => {
    const { dialect, exec, reset } = harness()
    const files = await readShippedMigrations(dialect === "pg" ? "postgres" : dialect)
    const created = files.flatMap((file) => [...file.sql.matchAll(/^CREATE TABLE (?:IF NOT EXISTS )?(?:framework_test\.)?[`"]?(\w+)/gim)].map((match) => match[1]!))
    const calls = uses()
    expect(created.length).toBeGreaterThan(25)
    expect(Object.keys(calls).sort()).toEqual([...created].sort())
    await reset()
    const outcome = async (table: string): Promise<string> => { try { await calls[table]!(); return "works" } catch (error) { return (error as Error).message } }
    const found: Record<string, readonly [present: string, away: string]> = {}
    for (const table of created) {
      const present = await outcome(table)
      await exec(`ALTER TABLE {schema}${table} RENAME TO ${table}_away`)
      try { found[table] = [present, await outcome(table)] } finally { await exec(`ALTER TABLE {schema}${table}_away RENAME TO ${table}`) }
    }
    for (const [table, result] of Object.entries(found)) found[table] = [result[0], result[1].includes(`${table} does not exist`) ? "names it" : result[1]]
    expect(found).toEqual(Object.fromEntries(created.map((table) => [table, ["works", "names it"]])))
    await reset()
  }, 60_000)
}
