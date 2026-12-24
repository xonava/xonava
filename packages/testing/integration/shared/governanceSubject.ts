/** A subject's export, erasure and retention against a real database, through the drizzle repositories and framework tables. */
import { expect, it } from "vitest"
import { encodeExecutionScopeId } from "@xonava/core/domain"
import { createAuditKeyring, createAuditSealer, type AuditKeyring, type AuditRecord, type AuditSealer } from "@xonava/core/events"
import {
  createBusinessRetentionPrunes, createGovernanceManagement, createSubjectErasure, createSubjectExport, createSubjectKeys, ERASED, LegalHoldError, withSubjectKeys,
  type FrameworkDataScrubber, type GovernanceRequestStore, type LegalHoldStore, type SubjectKeyStore,
} from "@xonava/core/governance"
import type { ObjectStore } from "@xonava/core/object-store"
import { governanceEnvironment, governanceRequestContext } from "./governanceRequest.js"
import { auditCommand, createTenantScopedPersistenceProvider, type EntityDescriptor, type PersistenceProvider } from "@xonava/core/persistence"
import { secretReference } from "@xonava/core/secrets"

interface Row { id: string; tenantId: string; customerId: string; email?: string | null; note?: string | null; secret?: string | null; label?: string | null; createdAt?: Date }
const string = { type: "string" } as const
const nullable = { type: "string", nullable: true } as const
export const ORDERS: EntityDescriptor<Row> = {
  name: "orders", primaryKey: "id", tenantField: "tenantId",
  fields: { id: string, tenantId: string, customerId: string, email: string, note: nullable, secret: nullable } as never,
  governance: { subject: { type: "customer", field: "customerId" }, personalFields: { email: { fixed: "removed" }, note: "null", secret: "destroy-key" } },
}
export const CARTS: EntityDescriptor<Row> = {
  name: "carts", primaryKey: "id", tenantField: "tenantId",
  fields: { id: string, tenantId: string, customerId: string, label: nullable, createdAt: { type: "datetime" } } as never,
  governance: { subject: { type: "customer", field: "customerId" }, retention: { after: "createdAt", days: 30, action: "delete" }, personalFields: { customerId: "delete", label: "null" } },
}
export interface SubjectHarness {
  readonly dialect: "pg" | "mysql" | "d1"
  /** Unscoped provider with orders, carts and the sealed audit table. */
  provider(sealer: AuditSealer): PersistenceProvider
  readonly holds: LegalHoldStore
  readonly requests: GovernanceRequestStore
  readonly keys: SubjectKeyStore
  scrubber(keyring: AuditKeyring): FrameworkDataScrubber
  chain(keyring: AuditKeyring): { link(): Promise<unknown>; verify(): Promise<{ status: string; findings: readonly unknown[] }> }
  insert(table: "idempotency" | "outbox" | "jobs" | "temporalRevisions" | "invoices", row: Record<string, unknown>): Promise<void>
  /** Every row of every table of the database, as one string. */
  dump(): Promise<string>
  reset(): Promise<void>
}

const MARKER = "zzmarker"
const keyring = createAuditKeyring({ async resolve() { return { value: "governance-audit-key-000000000000000" } } }, { activeKeyId: "k1", keys: { k1: secretReference("mem", "k1") } })
const fieldKey = { id: "f1", material: new Uint8Array(32).fill(7) }
const fieldKeys = { currentKey: async () => fieldKey, keyById: async () => fieldKey }

function memoryObjects(): ObjectStore & { text(key: string): string; keys(): string[] } {
  const stored = new Map<string, Uint8Array>()
  return {
    async put(input) { stored.set(input.key, input.body as Uint8Array); return { key: input.key, contentLength: input.contentLength } },
    async get() { return null },
    async head() { return null },
    async delete(reference) { return stored.delete(reference.key) },
    text: (key) => new TextDecoder().decode(stored.get(key)),
    keys: () => [...stored.keys()],
  }
}

export function registerGovernanceSubjectTests(harness: () => SubjectHarness): void {
  const sealer = createAuditSealer(keyring)
  const persistence = (tenantId: string) => createTenantScopedPersistenceProvider(harness().provider(sealer), tenantId)
  const subjectKeys = () => createSubjectKeys(harness().keys, fieldKeys)
  const keyed = (tenantId: string) => withSubjectKeys(persistence(tenantId), tenantId, subjectKeys())
  const entities = [{ entity: ORDERS }, { entity: CARTS }]
  const old = new Date(Date.now() - 90 * 86_400_000)

  async function seed(): Promise<void> {
    const h = harness()
    await h.reset()
    const d1 = h.dialect === "d1"
    const json = (value: unknown) => (d1 ? JSON.stringify(value) : value)
    const scope = encodeExecutionScopeId({ kind: "tenant", tenantId: "t1" })
    const orders = keyed("t1").repository<Row>(ORDERS as never)
    await orders.insert({ id: "ord-1", tenantId: "t1", customerId: "c1", email: `${MARKER}@x`, note: MARKER, secret: `${MARKER}-secret` }).catch((e) => { console.log("D1ERR", e.cause ?? e, e.details); throw e })
    await orders.insert({ id: "ord-2", tenantId: "t1", customerId: "c2", email: "other@x", note: "kept" })
    await keyed("t2").repository<Row>(ORDERS as never).insert({ id: "ord-3", tenantId: "t2", customerId: "c1", email: "elsewhere@x", note: "kept" })
    const carts = persistence("t1").repository<Row>(CARTS as never)
    await carts.insert({ id: "cart-1", tenantId: "t1", customerId: "c1", label: MARKER, createdAt: new Date() })
    await carts.insert({ id: "cart-2", tenantId: "t1", customerId: "c1", label: MARKER, createdAt: new Date() })
    await h.insert("invoices", { id: "inv-1", cartId: "cart-2" })
    const audit: AuditRecord = { id: "a1", occurredAt: new Date(), action: "update", resourceType: "orders", resourceId: "ord-1", actor: { id: "c1", kind: "human", authentication: { kind: "anonymous" } } as AuditRecord["actor"], tenantId: "t1", oldValue: { email: MARKER }, newValue: { email: MARKER }, metadata: { note: MARKER } }
    await (h.provider(sealer) as unknown as { executeSemanticAtomicBatch(commands: unknown[]): Promise<unknown> }).executeSemanticAtomicBatch([auditCommand(audit)])
    await h.chain(keyring).link()
    await h.insert("idempotency", { id: "i1", scope, key: "k1", fingerprint: "f", token: "t", status: "completed", result: json({ id: "ord-1", email: MARKER }), ...(d1 ? { createdAt: Date.now() } : {}) })
    await h.insert("outbox", { id: "e1", tenantId: "t1", idempotencyScope: scope, idempotencyKey: "k1", eventFingerprint: "f", eventType: "made", eventVersion: 1, aggregateType: "orders", aggregateId: "ord-1", payload: { email: MARKER }, occurredAt: new Date(), createdAt: new Date() })
    await h.insert("jobs", { id: "j1", jobType: "mail", jobVersion: 1, tenantId: "t1", scope: "tenant", scopeKey: "t1", payload: json({ order: "ord-1", to: MARKER }), status: "succeeded", runAt: new Date(), idempotencyScope: scope, fingerprint: "f", createdAt: new Date() })
    await h.insert("temporalRevisions", { scopeId: scope, entityType: "orders", entityId: "ord-1", revision: 1, kind: "created", state: json({ email: MARKER }), ...(d1 ? { occurredAtMs: Date.now() } : { occurredAt: new Date() }) })
  }

  const management = (allow = true, sealing: AuditSealer = sealer) => createGovernanceManagement({
    provider: harness().provider(sealing) as never, holds: harness().holds, requests: harness().requests, environment: governanceEnvironment(), authorize: () => allow,
  })
  const caller = governanceRequestContext("officer", "t1")
  const erasureObjects = memoryObjects()
  const erasure = (overrides: Partial<Parameters<typeof createSubjectErasure>[0]> = {}) => createSubjectErasure({
    entities, persistence, holds: harness().holds, requests: harness().requests, scrubber: harness().scrubber(keyring), objects: erasureObjects, keys: subjectKeys(), audit: async () => {}, ...overrides,
  })

  async function assertErased(): Promise<void> {
    const h = harness()
    expect(await h.dump()).not.toContain(MARKER)
    expect(await persistence("t1").repository<Row>(CARTS as never).findById("cart-1")).toBeNull()
    // Referenced by an invoice: anonymized instead of deleted.
    expect(await persistence("t1").repository<Row>(CARTS as never).findById("cart-2")).toMatchObject({ label: null })
    expect((await keyed("t1").repository<Row>(ORDERS as never).findById("ord-1"))!.secret).toEqual(ERASED)
    await expect(keyed("t1").repository<Row>(ORDERS as never).insert({ id: "ord-9", tenantId: "t1", customerId: "c1", email: "e", secret: "s" })).rejects.toThrow(/destroyed/)
    expect(await persistence("t2").repository<Row>(ORDERS as never).findById("ord-3")).toMatchObject({ email: "elsewhere@x", note: "kept" })
    expect(await persistence("t1").repository<Row>(ORDERS as never).findById("ord-2")).toMatchObject({ email: "other@x" })
    await h.chain(keyring).link()
    expect((await h.chain(keyring).verify()).findings).toEqual([])
  }

  it("exports only what the caller's view shows, with a manifest, within the tenant", async () => {
    await seed()
    const objects = memoryObjects()
    const exporter = createSubjectExport({ entities, persistence: keyed, requests: harness().requests, objects, exclusions: ["logs"] })
    const request = await management().requestExport(caller, { subjectType: "customer", subjectId: "c1", reason: "asked" })
    await expect(exporter.run("t1", request.id)).rejects.toThrow(/view/)
    await expect(exporter.run("t2", request.id, (_, row) => row)).rejects.toThrow(/not found/i)
    const done = await exporter.run("t1", request.id, (entity, row) => (entity === "orders" ? { id: row.id } : null))
    expect(done.state).toBe("completed")
    const manifest = JSON.parse(objects.text((done.progress as { manifestKey: string }).manifestKey))
    expect(manifest).toMatchObject({ full: false, exclusions: ["logs"], entities: [{ entity: "orders", rows: 1 }, { entity: "carts", rows: 0 }] })
    expect(manifest.parts).toHaveLength(1)
    expect(objects.text(manifest.parts[0].key)).toBe('{"id":"ord-1"}\n')
    expect(await exporter.expire("t1", request.id, harness().holds)).toBe(0)
    await expect(management(false).requestErasure(caller, { subjectType: "customer", subjectId: "c1", reason: "r" })).rejects.toThrow(/not allowed/i)
    await expect(management().getRequest(governanceRequestContext("x", "t2"), request.id)).rejects.toThrow(/not found/i)
  })

  it("removes the subject's export objects before completing", async () => {
    await seed()
    const exporter = createSubjectExport({ entities, persistence: keyed, requests: harness().requests, objects: erasureObjects })
    const exported = await management().requestExport(caller, { subjectType: "customer", subjectId: "c1", reason: "asked", full: true })
    await exporter.run("t1", exported.id)
    expect(erasureObjects.keys().length).toBeGreaterThan(1)
    const request = await management().requestErasure(caller, { subjectType: "customer", subjectId: "c1", reason: "asked" })
    expect(await erasure().run("t1", request.id)).toMatchObject({ state: "completed", progress: { frameworkScrubbed: true } })
    expect(erasureObjects.keys()).toEqual([])
  })

  it("is blocked by a hold, deletes nothing held, and completes after release leaving no marker anywhere", async () => {
    await seed()
    const request = await management().requestErasure(caller, { subjectType: "customer", subjectId: "c1", reason: "asked" })
    const hold = await management().placeHold(caller, { target: { kind: "resource", entity: "carts", id: "cart-1" }, reason: "case" })
    await expect(persistence("t1").repository<Row>(CARTS as never).delete("cart-1", {} as never)).rejects.toThrow(LegalHoldError)
    expect((await erasure().run("t1", request.id)).state).toBe("blocked")
    expect(await harness().dump()).toContain(MARKER)
    expect(await persistence("t1").repository<Row>(CARTS as never).findById("cart-1")).not.toBeNull()
    await management().releaseHold(caller, { id: hold.id, reason: "closed" })
    const done = await erasure().run("t1", request.id)
    expect(done.progress).not.toHaveProperty("detail")
    expect(done.progress).toMatchObject({ keyDestroyed: true })
    expect(done.state).toBe("completed")
    expect(JSON.stringify(done)).not.toContain(MARKER)
    await assertErased()
  })

  it("resumes after a crash at every step", async () => {
    let crashes = 0
    for (let at = 1; ; at += 1) {
      await seed()
      const request = await management().requestErasure(caller, { subjectType: "customer", subjectId: "c1", reason: "asked" })
      let calls = 0
      const crash = () => { calls += 1; if (calls === at) throw new Error("crash") }
      const real = harness()
      const scrubber = real.scrubber(keyring)
      const flaky = erasure({
        scrubber: { scrub: async (scrub) => { crash(); const out = await scrubber.scrub(scrub); crash(); return out } },
        requests: { ...real.requests, update: async (next) => { crash(); return real.requests.update(next) } },
        invalidate: async () => crash(),
      })
      await flaky.run("t1", request.id).catch(() => undefined)
      const done = await erasure().run("t1", request.id)
      expect(done.state, `crash at ${at}`).toBe("completed")
      await assertErased()
      if (calls < at) break
      crashes += 1
    }
    expect(crashes).toBeGreaterThan(10)
  }, 180_000)

  it("applies business retention to due rows only, counting first, and passes over held ones", async () => {
    await seed()
    const carts = persistence("t1").repository<Row>(CARTS as never)
    await carts.insert({ id: "cart-old", tenantId: "t1", customerId: "c2", createdAt: old })
    await carts.insert({ id: "cart-held", tenantId: "t1", customerId: "c3", createdAt: old })
    const summaries: unknown[] = []
    const [prune] = createBusinessRetentionPrunes({ entities, persistence, holds: harness().holds, tenants: async () => ["t1", "t2"], audit: async (summary) => { summaries.push(summary) } })
    await management().placeHold(caller, { target: { kind: "subject", subjectType: "customer", subjectId: "c3" }, reason: "case" })
    expect(await prune!.count!(10)).toMatchObject({ count: 1 })
    expect(await prune!.run(10)).toEqual({ deleted: 1 })
    expect(await prune!.run(10)).toEqual({ deleted: 0 })
    expect(await carts.findById("cart-old")).toBeNull()
    expect(await carts.findById("cart-held")).not.toBeNull()
    expect(summaries[0]).toMatchObject({ tenantId: "t1", entity: "carts", deleted: 1, held: 1 })
  })

  it("commits no hold, release or request when the audit record cannot be written", async () => {
    await seed()
    const hold = await management().placeHold(caller, { target: { kind: "resource", entity: "carts", id: "cart-1" }, reason: "case" })
    const broken = management(true, { ...sealer, seal: async () => { throw new Error("audit unavailable") } } as never)
    await expect(broken.placeHold(caller, { target: { kind: "tenant" }, reason: "case" })).rejects.toThrow()
    await expect(broken.releaseHold(caller, { id: hold.id, reason: "r" })).rejects.toThrow()
    await expect(broken.requestErasure(caller, { subjectType: "customer", subjectId: "c1", reason: "asked" })).rejects.toThrow()
    expect((await harness().holds.active("t1")).map((active) => active.id)).toEqual([hold.id])
    expect(await harness().dump()).not.toContain("asked")
  })

  it("leaves a row whose retention date moved after the sweep read it", async () => {
    await seed()
    const carts = persistence("t1").repository<Row>(CARTS as never)
    await carts.insert({ id: "cart-old", tenantId: "t1", customerId: "c2", createdAt: old })
    await carts.insert({ id: "cart-scrubbed", tenantId: "t1", customerId: "c2", createdAt: old })
    const moving = harness().holds
    let moved = false
    const holds: LegalHoldStore = { ...moving, active: async (tenantId) => {
      if (!moved) { moved = true; await carts.update("cart-old", { createdAt: new Date() } as never, {} as never) }
      return moving.active(tenantId)
    } }
    const [prune] = createBusinessRetentionPrunes({ entities, persistence, holds, tenants: async () => ["t1"], audit: async () => {} })
    expect(await prune!.run(10)).toEqual({ deleted: 1 })
    expect(await carts.findById("cart-old")).not.toBeNull()
    expect(await carts.findById("cart-scrubbed")).toBeNull()
  })

  for (const isolationLevel of ["repeatable read", "serializable"] as const) {
    it(`never deletes past a hold placed after a ${isolationLevel} transaction took its snapshot`, async ({ skip }) => {
      if (harness().dialect === "d1") skip()
      await seed()
      const provider = persistence("t1") as unknown as { runInTransaction<T>(work: (tx: PersistenceProvider) => Promise<T>, options: object): Promise<T> }
      let attempts = 0
      const deleted = provider.runInTransaction(async (tx) => {
        const carts = tx.repository<Row>(CARTS as never)
        expect(await carts.findById("cart-1")).not.toBeNull()
        if (++attempts === 1) await management().placeHold(caller, { target: { kind: "resource", entity: "carts", id: "cart-1" }, reason: "case" })
        await carts.delete("cart-1", {} as never)
      }, { isolationLevel })
      await expect(deleted).rejects.toThrow()
      expect(await persistence("t1").repository<Row>(CARTS as never).findById("cart-1")).not.toBeNull()
    }, 30_000)
  }

  it("makes a hold wait for a delete already running, and blocks the next one", async ({ skip }) => {
    if (harness().dialect === "d1") skip()
    await seed()
    const holds = management()
    let placed: Promise<unknown> | undefined
    let finished = false
    const provider = persistence("t1") as unknown as { runInTransaction<T>(work: (tx: PersistenceProvider) => Promise<T>): Promise<T> }
    await provider.runInTransaction(async (tx) => {
      await tx.repository<Row>(CARTS as never).delete("cart-1", {} as never)
      placed = holds.placeHold(caller, { target: { kind: "tenant" }, reason: "case" }).then(() => { finished = true })
      await new Promise((resolve) => setTimeout(resolve, 300))
      expect(finished).toBe(false)
    })
    await placed
    await expect(persistence("t1").repository<Row>(ORDERS as never).delete("ord-2", {} as never)).rejects.toThrow(LegalHoldError)
  })
}
