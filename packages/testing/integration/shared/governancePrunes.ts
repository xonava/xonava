/**
 * Every prune of the framework against a real database, with a legal hold in place and after its release. Rows are written
 * through the shipped drizzle schema, so one seeding serves PostgreSQL, MySQL and D1.
 */
import { describe, expect, it } from "vitest"
import { getTableName, type Table } from "drizzle-orm"
import { encodeExecutionScopeId } from "@xonava/core/domain"
import { Predicate } from "@xonava/core/domain"
import { createFieldEncryption } from "@xonava/core/encryption"
import type { FieldEncryption } from "@xonava/core/encryption"
import { deleteCommand, type SemanticAtomicBatchProvider } from "@xonava/core/persistence"
import { WEBHOOK_ENDPOINT_ENTITY, type WebhookStore } from "@xonava/core/webhooks"
import { LegalHoldError, newLegalHold, releaseFields, type FrameworkDataScrubber, type LegalHoldStore } from "@xonava/core/governance"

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
  quota(): Promise<number>
  quotaReceipts(): Promise<number>
  inbox(): Promise<number>
  approvals(): Promise<number>
  apiKeys(): Promise<number>
  webhookDeliveries(): Promise<number>
  notifications(): Promise<number>
}
export interface GovernancePruneHarness {
  readonly dialect: "pg" | "mysql" | "d1"
  /** A drizzle database over the same tables. */
  readonly db: unknown
  readonly tables: Tables
  readonly holds: LegalHoldStore
  readonly prunes: PruneStores
  reset(): Promise<void>
  /** Runs one statement; `{schema}` is the prefix of the framework tables. */
  exec(statement: string): Promise<unknown>
  webhooks: WebhookStore
  /** Has the webhook tables registered, so a delete goes through the guard of a semantic batch. */
  persistence: SemanticAtomicBatchProvider
  scrubber: FrameworkDataScrubber
  /** The same scrubber, able to read the inputs the approval service sealed. */
  sealedScrubber(fieldEncryption: FieldEncryption): FrameworkDataScrubber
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

const delivery = (id: string, customerId: string, status: string) => ({
  id, tenantId: "t1", endpointId: "whe_1", eventId: `event-${id}`, eventType: "made", body: JSON.stringify({ customerId, note: `note of ${customerId}` }), status, attempts: 0, generation: 1, history: "[]", createdAt: OLD.toISOString(), updatedAt: OLD.toISOString(),
})
const notification = (id: string, recipientId: string) => ({
  id, scopeId: encodeExecutionScopeId({ kind: "tenant", tenantId: "t1" }), tenantId: "t1", recipientId, type: "made", payloadVersion: 1, payload: "{}", dedupeKey: id, folder: "inbox", unread: 1, createdAt: OLD.toISOString(), expiresAt: OLD.toISOString(),
})
const endpoint = { id: "whe_1", tenantId: "t1", url: "https://example.test/hook", description: "", eventTypes: "[\"made\"]", status: "active", statusReason: null, secrets: "[]", consecutiveFailures: 0, version: 1, createdAt: OLD.toISOString(), updatedAt: OLD.toISOString() }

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
      { name: "quota", table: "quotaWindows", tied: true, seed: [["quotaWindows", { bucket: "b1", scopeId: scopeId("t1"), quotaKey: "exports", used: 1, resetAtMs: 1 }]] },
      { name: "quotaReceipts", table: "quotaReceipts", tied: true, seed: [["quotaReceipts", { receiptKey: "r1", scopeId: scopeId("t1"), bucket: "b1", amount: 1, quotaLimit: 1, used: 1, resetAtMs: 1, released: 0 }]] },
      { name: "approvals", table: "approvals", tied: true, seed: [["approvals", proposal("a1", "rejected")]] },
      { name: "apiKeys", table: "apiKeys", tied: true, seed: [["apiKeys", { id: "key1", scopeId: scopeId("t1"), accountId: "sa1", secretHash: "h", lastFour: "abcd", scopes: [], createdBy: "c1", createdAt: OLD, expiresAt: OLD, revision: 1 }]] },
      { name: "notifications", table: "notifications", tied: true, seed: [["notifications", notification("ntf_1", "c1")]] },
      { name: "webhookDeliveries", table: "webhookDeliveries", tied: true, seed: [["webhookDeliveries", delivery("whd_1", "c1", "succeeded")]] },
      { name: "inbox", table: mysql ? "atomicRecords" : "inboxRecords", tied: false, seed: [[mysql ? "atomicRecords" : "inboxRecords", { recordKey: "r1", record: json({ state: "processed", processedAt: OLD.toISOString() }) }]] },
    ]
  }

  const count = async (table: string): Promise<number> => (await (harness().db as Db).select().from(harness().tables[table]!)).length

  it.each(["jobs", "jobProgress", "idempotency", "audit", "outboxTable", "workflowSignals", "workflowInstances", "temporal", "sequence", "quota", "quotaReceipts", "inbox", "approvals", "notifications", "apiKeys", "webhookDeliveries"] as const)("a hold stops the %s prune until it is released", async (name) => {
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

  it("a hold keeps a tenant's webhook endpoints and deliveries from every delete", async () => {
    const { db, tables, holds: store, webhooks, persistence } = harness()
    await harness().reset()
    await (db as Db).insert(tables.webhookEndpoints!).values(endpoint)
    await (db as Db).insert(tables.webhookDeliveries!).values(delivery("whd_1", "c1", "pending"))
    const hold = newLegalHold({ tenantId: "t1", target: { kind: "tenant" }, reason: "case 1", actorId: "u1" }, 0, { id: "hold-webhooks", at: new Date() })
    await store.place(hold)

    await expect(webhooks.assertDeletable("t1")).rejects.toThrow(LegalHoldError)
    await expect(webhooks.deleteEndpoint("t1", "whe_1")).rejects.toThrow(LegalHoldError)
    await expect(webhooks.deleteDeliveries("t1", "whe_1")).rejects.toThrow(LegalHoldError)
    await expect(persistence.executeSemanticAtomicBatch([deleteCommand({ entity: WEBHOOK_ENDPOINT_ENTITY, id: "whe_1", condition: Predicate.eq("tenantId", "t1") })])).rejects.toThrow()
    expect([await count("webhookEndpoints"), await count("webhookDeliveries")]).toEqual([1, 1])

    await store.release({ tenantId: "t1", id: hold.id, ...releaseFields({ id: hold.id, reason: "closed", actorId: "u1" }, new Date()) })
    await expect(webhooks.deleteEndpoint("t1", "whe_1")).resolves.toBe(true)
    expect([await count("webhookEndpoints"), await count("webhookDeliveries")]).toEqual([0, 0])
  })

  it("erasure redacts deliveries that name the subject, skips pending ones and removes them from account and key actors", async () => {
    const { db, tables, scrubber, webhooks } = harness()
    await harness().reset()
    for (const row of [delivery("whd_1", "c1", "pending"), delivery("whd_2", "c1", "succeeded"), delivery("whd_3", "c2", "pending")]) await (db as Db).insert(tables.webhookDeliveries!).values(row)
    await (db as Db).insert(tables.serviceAccounts!).values({ id: "sa1", scopeId: scopeId("t1"), name: "robot", status: "active", owner: "c1", attributes: {}, createdBy: "c1", createdAt: OLD, updatedAt: OLD, revision: 1 })

    expect(await scrubber.scrub({ tenantId: "t2", resources: [], terms: ["c1"] })).toEqual({})
    expect(await scrubber.scrub({ tenantId: "t1", resources: [], terms: ["c1"] })).toEqual({ webhookDeliveries: 2, serviceAccounts: 2 })
    expect(await webhooks.getDelivery("t1", "whd_1")).toMatchObject({ status: "skipped", generation: 2 })
    expect(await webhooks.getDelivery("t1", "whd_2")).toMatchObject({ status: "succeeded" })
    expect(await webhooks.getDelivery("t1", "whd_3")).toMatchObject({ status: "pending", generation: 1 })
    const rows = [...await (db as Db).select().from(tables.webhookDeliveries!), ...await (db as Db).select().from(tables.serviceAccounts!)]
    expect(JSON.stringify(rows.filter((row) => (row as { id: string }).id !== "whd_3"))).not.toContain("c1")
    expect(await scrubber.scrub({ tenantId: "t1", resources: [], terms: ["c1"] })).toEqual({})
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

  it("erasure reads a sealed input, and refuses to pass over an open one it cannot read", async () => {
    const { db, tables, scrubber, sealedScrubber } = harness()
    await harness().reset()
    const key = { id: "v1", material: new Uint8Array(32).fill(1) }
    const encryption = createFieldEncryption({ keys: { currentKey: async () => key, keyById: async () => key } })
    const sealed = async (id: string, customerId: string) => ({
      ...proposal(id, "approved"), expiresAtMs: Date.now() + DAY, resourceType: "order-draft", resourceId: id, proposerId: "u9",
      payload: await encryption.session().sealDocument({ kind: "approval", tenantId: "t1", id }, JSON.stringify({ customerId, note: "marker" })),
    })
    for (const row of [await sealed("of-c1", "c1"), await sealed("of-c2", "c2")]) await (db as Db).insert(tables.approvals!).values(row)
    const request = { tenantId: "t1", resources: [{ type: "customer", id: "c1" }], terms: ["c1"] }
    const statuses = async () => Object.fromEntries((await (db as Db).select().from(tables.approvals!) as { id: string; status: string }[]).map((row) => [row.id, row.status]))

    await expect(scrubber.scrub(request)).rejects.toThrow(/fieldEncryption/)
    expect(await statuses()).toEqual({ "of-c1": "approved", "of-c2": "approved" })
    expect(await sealedScrubber(encryption).scrub(request)).toEqual({ approvals: 1 })
    expect(await statuses()).toEqual({ "of-c1": "rejected", "of-c2": "approved" })
    const rows = await (db as Db).select().from(tables.approvals!) as { id: string; payload: string }[]
    expect(rows.find((row) => row.id === "of-c1")!.payload).toBe("{}")
  })

  it("erasure removes the subject from every decision they took, past one page", async () => {
    const { db, tables, scrubber } = harness()
    await harness().reset()
    for (let index = 0; index < 120; index += 1) await (db as Db).insert(tables.approvals!).values({ ...proposal(`other-${index}`, "applied"), proposerId: "u9", resourceId: "o9" })
    for (let index = 0; index < 120; index += 1) await (db as Db).insert(tables.approvalDecisions!).values({ id: `d${index}`, tenantId: "t1", approvalId: `other-${index}`, approverId: "c1", approver: "{}", decision: "approve", inputDigest: "d1", reason: "marker", decidedAtMs: 1 })
    await scrubber.scrub({ tenantId: "t1", resources: [], terms: ["c1"] })
    const rows = await (db as Db).select().from(tables.approvalDecisions!) as { approverId: string; reason: string | null }[]
    expect(rows.filter((row) => row.approverId === "c1" || row.reason !== null)).toEqual([])
  }, 60_000)
}

/**
 * What every store answers on a database that was given the legal holds alone: the domain that is missing and the command that adds it.
 * Runs last, because it takes the other tables away.
 */
export function registerMissingDomainTests(harness: () => GovernancePruneHarness): void {
  describe("on a database without the domain", () => {
    const domains: Record<keyof PruneStores, string> = {
      jobs: "jobs", jobProgress: "jobs", idempotency: "idempotency", audit: "audit", outboxTable: "events", inbox: "events", workflowSignals: "workflows", workflowInstances: "workflows", temporal: "temporal",
      sequence: "sequences", quota: "quotas", quotaReceipts: "quotas", approvals: "approvals", apiKeys: "machine-identity", webhookDeliveries: "webhooks", notifications: "notifications",
    }
    const missing = (domain: string) => new RegExp(`the domain ${domain} was not applied to this database\\. Fix: run \`xonava migrate apply --domains ${domain} --yes\``)

    it("the erasure scrubs what is recorded and leaves the rest out", async () => {
      const { exec, scrubber, tables } = harness()
      const kept = ["schemaVersion", "governanceHolds", "governanceGate", "idempotencyAssertions"]
      const names = Object.entries(tables).filter(([key]) => !kept.includes(key)).map(([, table]) => `{schema}${getTableName(table as Table)}`)
      // SQLite drops one table a statement; the others refuse to drop a table that another one still refers to.
      for (const list of harness().dialect === "d1" ? names : [names.join(", ")]) await exec(`DROP TABLE ${list}`)
      const request = { tenantId: "t1", resources: [], terms: ["c1"] }
      // Still recorded: the tables are gone, not deselected, so the erasure fails instead of passing over them.
      await expect(scrubber.scrub(request)).rejects.toThrow(/does not exist/)
      await exec("DELETE FROM {schema}xonava_schema_version WHERE migration_id NOT IN ('base', 'base/0001_baseline', 'legal-holds', 'legal-holds/0001_baseline')")
      expect(await scrubber.scrub(request)).toEqual({})
    })

    it.each(Object.keys(domains) as (keyof PruneStores)[])("the %s prune names it", async (name) => {
      await expect(harness().prunes[name]()).rejects.toThrow(missing(domains[name]))
    })

    it("a read and an atomic batch name it, and legal holds still work", async () => {
      const { webhooks, persistence, holds } = harness()
      await expect(webhooks.getDelivery("t1", "whd_1")).rejects.toThrow(missing("webhooks"))
      await expect(persistence.executeSemanticAtomicBatch([deleteCommand({ entity: WEBHOOK_ENDPOINT_ENTITY, id: "whe_1", condition: Predicate.eq("tenantId", "t1") })])).rejects.toThrow(missing("webhooks"))
      const hold = newLegalHold({ tenantId: "t1", target: { kind: "tenant" }, reason: "case 1", actorId: "u1" }, 0, { id: "hold-alone", at: new Date() })
      await expect(holds.place(hold)).resolves.not.toThrow()
    })
  })
}
