/**
 * Every prune of the framework against a real database, with a legal hold in place and after its release. Rows are written
 * through the shipped drizzle schema, so one seeding serves PostgreSQL, MySQL and D1.
 */
import { expect, it } from "vitest"
import { encodeExecutionScopeId } from "@xonava/core/domain"
import { newLegalHold, releaseFields, type FrameworkDataScrubber, type LegalHoldStore } from "@xonava/core/governance"

export type Tables = Record<string, object>
export interface PruneStores {
  jobs(): Promise<number>
  jobProgress(): Promise<number>
  idempotency(): Promise<number>
  audit(): Promise<number>
  outboxTable(): Promise<number>
  workflowSignals(): Promise<number>
  workflowInstances(): Promise<number>
  temporal(): Promise<number>
  sequence(): Promise<number>
  inbox(): Promise<number>
  approvals(): Promise<number>
}
export interface GovernancePruneHarness {
  readonly dialect: "pg" | "mysql" | "d1"
  /** A drizzle database over the same tables. */
  readonly db: unknown
  readonly tables: Tables
  readonly holds: LegalHoldStore
  readonly prunes: PruneStores
  reset(): Promise<void>
  scrubber: FrameworkDataScrubber
}

interface Db {
  insert(table: object): { values(row: object): PromiseLike<unknown> }
  select(): { from(table: object): PromiseLike<unknown[]> }
}

export const DAY = 86_400_000
const OLD = new Date(Date.now() - 30 * DAY)

const proposal = (id: string, status: string) => ({
  id, tenantId: "t1", operationKey: "order.cancel", definitionVersion: 1, status, revision: 1, payload: "{\"note\":\"marker\"}", inputDigest: "d1", proposerId: "c1", proposerAuthority: "{}",
  resourceType: "order", resourceId: "o1", resourceVersion: "1", requiredApprovals: 1, createdAtMs: 1, expiresAtMs: 2, closedAtMs: status === "rejected" || status === "applied" ? 2 : null,
})

export function registerGovernancePruneTests(harness: () => GovernancePruneHarness): void {
  const scopeId = (tenantId: string) => encodeExecutionScopeId({ kind: "tenant", tenantId })

  /** Per prune: the table it deletes from, the rows that make one row due, and whether its rows name their tenant. */
  const cases = (): { name: keyof PruneStores; table: string; tied: boolean; seed: [string, object][] }[] => {
    const { dialect } = harness()
    const d1 = dialect === "d1"
    const json = (value: unknown) => (d1 ? JSON.stringify(value) : value)
    const scope = { kind: "tenant", tenantId: "t1" }
    const job = (status: string) => ({ id: "j1", jobType: "work", jobVersion: 1, tenantId: "t1", scope: "tenant", scopeKey: "t1", payload: json({}), status, runAt: OLD, idempotencyScope: scopeId("t1"), fingerprint: "f1", completedAt: OLD, createdAt: OLD })
    const workflow = { id: "w1", workflowType: "flow", workflowVersion: 1, executionScope: json(scope), status: "succeeded", currentStep: "a", variables: json({}), ...(dialect === "mysql" ? { compensationStack: [] } : {}), ...(d1 ? { createdAtMs: OLD.getTime(), updatedAtMs: OLD.getTime() } : { createdAt: OLD, updatedAt: OLD }) }
    const signal = { id: "s1", ...(d1 ? { seq: 1 } : {}), instanceId: "w1", name: "go", payload: json({}), ...(d1 ? { deliveredAtMs: OLD.getTime(), closedAtMs: OLD.getTime() } : { closedAt: OLD }) }
    const history = { scopeId: scopeId("t1"), entityType: "order", entityId: "o1", revision: 1, ...(d1 ? { occurredAtMs: OLD.getTime() } : { occurredAt: OLD }) }
    const audit = { id: "a1", createdAt: OLD, tenantId: "t1", action: "create", resourceType: "order", resourceId: "o1", actorId: "u1", actorType: "user" }
    const idempotency = { id: "i1", scope: scopeId("t1"), key: "k1", fingerprint: "f1", token: "tk", status: "completed", ...(d1 ? { createdAt: OLD.getTime(), completedAt: OLD.getTime() } : { createdAt: OLD, completedAt: OLD }) }
    const outbox = { id: "e1", tenantId: "t1", idempotencyScope: scopeId("t1"), idempotencyKey: "k1", eventFingerprint: "f1", eventType: "made", eventVersion: 1, aggregateType: "order", aggregateId: "o1", payload: {}, occurredAt: OLD, createdAt: OLD }
    const mysql = dialect === "mysql"
    return [
      { name: "jobs", table: "jobs", tied: true, seed: [["jobs", job("succeeded")]] },
      { name: "jobProgress", table: "jobProgress", tied: true, seed: [["jobs", job("succeeded")], ["jobProgress", { jobId: "j1", attempt: 1, sequence: 1, ...(d1 ? { updatedAtMs: OLD.getTime() } : { updatedAt: OLD }) }]] },
      { name: "idempotency", table: mysql ? "idempotency" : "idempotencyReceipts", tied: true, seed: [[mysql ? "idempotency" : "idempotencyReceipts", idempotency]] },
      { name: "audit", table: mysql ? "audit" : "auditRecords", tied: true, seed: [[mysql ? "audit" : "auditRecords", audit]] },
      { name: "outboxTable", table: mysql ? "outbox" : "outboxEvents", tied: true, seed: [[mysql ? "outbox" : "outboxEvents", outbox]] },
      { name: "workflowSignals", table: "workflowSignals", tied: true, seed: [["workflows", workflow], ["workflowSignals", signal]] },
      { name: "workflowInstances", table: "workflows", tied: true, seed: [["workflows", workflow]] },
      { name: "temporal", table: "temporalRevisions", tied: true, seed: [["temporalRevisions", { ...history, kind: "created", state: json({ total: 1 }) }], ["temporalSnapshots", { ...history, state: json({ total: 1 }) }]] },
      { name: "sequence", table: "sequences", tied: true, seed: [["sequences", { scopeId: scopeId("t1"), name: "invoice", period: "2000", value: 1 }]] },
      { name: "approvals", table: "approvals", tied: true, seed: [["approvals", proposal("a1", "rejected")]] },
      { name: "inbox", table: mysql ? "atomicRecords" : "inboxRecords", tied: false, seed: [[mysql ? "atomicRecords" : "inboxRecords", { recordKey: "r1", record: json({ state: "processed", processedAt: OLD.toISOString() }) }]] },
    ]
  }

  const count = async (table: string): Promise<number> => (await (harness().db as Db).select().from(harness().tables[table]!)).length

  it.each(["jobs", "jobProgress", "idempotency", "audit", "outboxTable", "workflowSignals", "workflowInstances", "temporal", "sequence", "inbox", "approvals"] as const)("a hold stops the %s prune until it is released", async (name) => {
    const { db, tables, holds: store, prunes } = harness()
    const found = cases().find((entry) => entry.name === name)!
    await harness().reset()
    for (const [table, row] of found.seed) await (db as Db).insert(tables[table]!).values(row)
    let made = 0
    const holds = {
      release: (input: { tenantId: string; id: string; reason: string; actorId: string }) => store.release({ tenantId: input.tenantId, id: input.id, ...releaseFields(input, new Date()) }),
    }
    const place = async (tenantId: string) => {
      const hold = newLegalHold({ tenantId, target: { kind: "subject", subjectType: "customer", subjectId: "c1" }, reason: "case 1", actorId: "u1" }, 0, { id: `hold-${tenantId}-${++made}`, at: new Date() })
      await store.place(hold)
      return hold
    }

    const held = await place("t1")
    expect(await prunes[name]()).toBe(0)
    expect(await count(found.table)).toBe(1)
    await holds.release({ tenantId: "t1", id: held.id, reason: "closed", actorId: "u1" })

    // Another tenant's hold keeps only rows that name no tenant.
    const other = await place("t2")
    expect(await prunes[name]()).toBe(found.tied ? 1 : 0)
    await holds.release({ tenantId: "t2", id: other.id, reason: "closed", actorId: "u1" })
    if (!found.tied) expect(await prunes[name]()).toBe(1)
    expect(await count(found.table)).toBe(0)
  })

  it("erasure closes an open proposal of the subject and removes its input and reasons, so it is never applied", async () => {
    const { db, tables, scrubber } = harness()
    await harness().reset()
    await (db as Db).insert(tables.approvals!).values(proposal("open", "approved"))
    await (db as Db).insert(tables.approvalDecisions!).values({ id: "d1", tenantId: "t1", approvalId: "open", approverId: "boss", approver: "{}", decision: "approve", inputDigest: "d1", reason: "marker", decidedAtMs: 1 })
    expect(await scrubber.scrub({ tenantId: "t2", resources: [{ type: "order", id: "o1" }], terms: ["o1"] })).toEqual({})
    await scrubber.scrub({ tenantId: "t1", resources: [{ type: "order", id: "o1" }], terms: ["o1"] })
    const rows = [...await (db as Db).select().from(tables.approvals!), ...await (db as Db).select().from(tables.approvalDecisions!)]
    expect(JSON.stringify(rows)).not.toContain("marker")
    expect(rows[0]).toMatchObject({ status: "rejected", revision: 2, payload: "{}" })
  })
}
