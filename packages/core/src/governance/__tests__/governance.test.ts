import { describe, expect, it } from "vitest"
import { BusinessRuleError, ConfigurationError, ConflictError, ForbiddenError, NotFoundError, ValidationError } from "../../domain"
import type { SemanticAtomicBatchProvider } from "../../persistence/atomicBatchCommands"
import { Predicate, type PredicateNode } from "../../domain/predicate"
import { pruneCountOf } from "../../operation/pruneCount"
import { actOnRow, rowsAfter } from "../rows"
import type { EntityDescriptor, PersistenceProvider } from "../../persistence/provider"
import { createMemory } from "../../approval/__tests__/memory"
import { createInMemoryGovernanceRequestStore, createInMemoryLegalHoldStore, createInMemorySubjectKeyStore } from "./stores"
import { context, environment } from "./context"
import {
  anonymizingPatch, createBusinessRetentionPrunes, createGovernanceManagement, newLegalHold, releaseFields, createSubjectErasure, createSubjectExport, createSubjectKeys, deletesRow, emptyErasureProgress,
  ERASED, ERASURE_BATCH, EXPORT_PAGE, GOVERNANCE_ACTIONS, governanceEntityKey, governanceOperationKey, governedEntities, holdCovers, isErasedValue, LegalHoldError, MAX_ACTIVE_HOLDS, MAX_HOLD_REASON, normalizeGovernance, rowHeld,
  SUBJECT_ENVELOPE_PREFIX, SubjectKeyDestroyedError, validateHoldTarget, withSubjectKeys, type GovernanceAction, type LegalHold, type GovernanceRequest, type LegalHoldTarget,
} from ".."

type Row = Record<string, unknown>

const fields = {
  id: { type: "string" }, tenantId: { type: "string" }, version: { type: "integer" }, deletedAt: { type: "datetime", nullable: true }, customerId: { type: "string" },
  email: { type: "string" }, note: { type: "string", nullable: true }, secret: { type: "string", encrypted: true }, closedAt: { type: "datetime" }, total: { type: "integer" },
} as const
const base = { name: "orders", primaryKey: "id", tenantField: "tenantId", versionField: "version", deletedAtField: "deletedAt", fields } as unknown as EntityDescriptor<Row>
const declare = (value: unknown, classifications = {}) => normalizeGovernance(base, value, classifications)
const subject = { type: "customer", field: "customerId" }

describe("governance declaration", () => {
  it("accepts every action and freezes the result", () => {
    const rules = { subject, retention: { after: "closedAt", days: 1, action: "delete" }, personalFields: { customerId: "delete", email: { fixed: "gone" }, note: "null", secret: "destroy-key" } }
    const out = declare(rules)
    expect(out).toEqual(rules)
    expect(Object.isFrozen(out) && Object.isFrozen(out.subject) && Object.isFrozen(out.personalFields) && Object.isFrozen(out.retention)).toBe(true)
    expect(declare({})).toEqual({})
    expect(declare({ subject, retention: { after: "closedAt", days: 36_500, action: "erase" }, personalFields: { note: "null", email: { fixed: "" } } }).retention?.action).toBe("erase")
  })

  it.each<[string, unknown, RegExp]>([
    ["not an object", 1, /governance is not an object/],
    ["null", null, /governance is not an object/],
    ["an array", [], /governance is not an object/],
    ["unknown key", { other: 1 }, /unknown key "other"/],
    ["unknown subject key", { subject: { ...subject, extra: 1 } }, /subject has the unknown key "extra"/],
    ["bad subject type", { subject: { type: "a b", field: "customerId" } }, /subject.type is not a name/],
    ["numeric subject type", { subject: { type: 1, field: "customerId" } }, /subject.type/],
    ["missing subject field", { subject: { type: "customer", field: "nope" } }, /subject.field names no declared field/],
    ["prototype field", { subject: { type: "customer", field: "toString" } }, /names no declared field/],
    ["tenant subject field", { subject: { type: "customer", field: "tenantId" } }, /is the tenant field/],
    ["personal fields without subject", { personalFields: { email: "delete" } }, /without a subject/],
    ["unknown personal field", { subject, personalFields: { nope: "delete" } }, /unknown key "nope"/],
    ["primary key", { subject, personalFields: { id: "delete" } }, /key, tenant, version or soft-delete/],
    ["tenant key", { subject, personalFields: { tenantId: "delete" } }, /key, tenant/],
    ["version key", { subject, personalFields: { version: "delete" } }, /key, tenant/],
    ["soft-delete key", { subject, personalFields: { deletedAt: "null" } }, /key, tenant/],
    ["subject field nulled", { subject, personalFields: { customerId: "null" } }, /is the subject field/],
    ["null on a required field", { subject, personalFields: { email: "null" } }, /not nullable/],
    ["destroy-key on plain field", { subject, personalFields: { email: "destroy-key" } }, /not encrypted/],
    ["fixed on a number", { subject, personalFields: { total: { fixed: "x" } } }, /fixed text on a string field/],
    ["fixed not a string", { subject, personalFields: { email: { fixed: 1 } } }, /fixed text/],
    ["unknown action", { subject, personalFields: { email: "wipe" } }, /is not an object/],
    ["extra action key", { subject, personalFields: { email: { fixed: "x", also: 1 } } }, /unknown key "also"/],
    ["retention on text", { retention: { after: "email", days: 1, action: "delete" } }, /not a date field/],
    ["retention days zero", { retention: { after: "closedAt", days: 0, action: "delete" } }, /retention.days/],
    ["retention days fraction", { retention: { after: "closedAt", days: 1.5, action: "delete" } }, /retention.days/],
    ["retention days large", { retention: { after: "closedAt", days: 36_501, action: "delete" } }, /retention.days/],
    ["retention action", { retention: { after: "closedAt", days: 1, action: "archive" } }, /not delete or erase/],
    ["retention unknown key", { retention: { after: "closedAt", days: 1, action: "delete", x: 1 } }, /unknown key "x"/],
    ["erase without fields", { retention: { after: "closedAt", days: 1, action: "erase" } }, /without personalFields/],
    ["erase with delete", { subject, retention: { after: "closedAt", days: 1, action: "erase" }, personalFields: { email: "delete" } }, /only with null and fixed/],
    ["erase with destroy-key", { subject, retention: { after: "closedAt", days: 1, action: "erase" }, personalFields: { secret: "destroy-key" } }, /only with null and fixed/],
  ])("refuses %s with a fix", (_, value, message) => {
    expect(() => declare(value)).toThrow(message)
    expect(() => declare(value)).toThrow(ConfigurationError)
    expect(() => declare(value)).toThrow(/Entity "orders".*Fix: .+\./)
  })

  it.each(["confidential", "restricted"])("requires an action for a %s field on an entity with a subject", (classification) => {
    expect(() => declare({ subject }, { email: classification })).toThrow(`field "email" is ${classification}`)
    expect(declare({ subject, personalFields: { email: "delete" } }, { email: classification }).personalFields).toEqual({ email: "delete" })
    expect(declare({}, { email: classification })).toEqual({})
    expect(declare({ subject }, { id: classification, tenantId: classification, customerId: classification, email: "public" })).toEqual({ subject })
  })

  it("reads the field's own classification too", () => {
    const entity = { ...base, fields: { ...fields, email: { type: "string", classification: "restricted" } } } as unknown as EntityDescriptor<Row>
    expect(() => normalizeGovernance(entity, { subject })).toThrow(/restricted/)
  })
})

describe("legal holds", () => {
  const row = { entity: "orders", id: "o1", subject: { type: "customer", id: "c1" } }
  it.each<[LegalHoldTarget, boolean]>([
    [{ kind: "tenant" }, true],
    [{ kind: "entity", entity: "orders" }, true], [{ kind: "entity", entity: "carts" }, false],
    [{ kind: "resource", entity: "orders", id: "o1" }, true], [{ kind: "resource", entity: "orders", id: "o2" }, false], [{ kind: "resource", entity: "carts", id: "o1" }, false],
    [{ kind: "subject", subjectType: "customer", subjectId: "c1" }, true], [{ kind: "subject", subjectType: "customer", subjectId: "c2" }, false], [{ kind: "subject", subjectType: "staff", subjectId: "c1" }, false],
  ])("%o covers the row: %s", (target, covered) => {
    expect(holdCovers(target, row)).toBe(covered)
    expect(validateHoldTarget(target)).toEqual(target)
  })

  it("covers no subjectless row by subject, and assumes the worst when the row id is unknown", () => {
    expect(holdCovers({ kind: "subject", subjectType: "customer", subjectId: "c1" }, { entity: "orders" })).toBe(false)
    expect(holdCovers({ kind: "resource", entity: "orders", id: "o1" }, { entity: "orders" })).toBe(true)
    expect(holdCovers({ kind: "resource", entity: "carts", id: "o1" }, { entity: "orders" })).toBe(false)
  })

  it.each([undefined, null, {}, { kind: "row" }, { kind: "entity" }, { kind: "entity", entity: "" }, { kind: "resource", entity: "orders" }, { kind: "subject", subjectType: "customer" }, { kind: "subject", subjectId: "c" }])("refuses the target %o", (target) => {
    expect(() => validateHoldTarget(target as never)).toThrow(ValidationError)
  })

  it("requires a reason, actor and tenant within bounds, and caps the active holds", () => {
    const input = { tenantId: "t1", target: { kind: "tenant" } as const, reason: "case", actorId: "u" }
    const made = { id: "h", at: new Date(0) }
    for (const bad of [{ reason: "" }, { reason: "  " }, { reason: "x".repeat(MAX_HOLD_REASON + 1) }, { actorId: "" }, { tenantId: "" }]) expect(() => newLegalHold({ ...input, ...bad }, 0, made)).toThrow(ValidationError)
    expect(newLegalHold(input, MAX_ACTIVE_HOLDS - 1, made)).toEqual({ id: "h", tenantId: "t1", target: input.target, reason: "case", placedBy: "u", placedAt: made.at })
    expect(() => newLegalHold(input, MAX_ACTIVE_HOLDS, made)).toThrow(/at most/)
    expect(releaseFields({ id: "h", reason: "r", actorId: "u" }, made.at)).toEqual({ releaseReason: "r", releasedBy: "u", releasedAt: made.at })
    for (const bad of [{ id: "" }, { reason: "" }, { actorId: "" }]) expect(() => releaseFields({ id: "h", reason: "r", actorId: "u", ...bad }, made.at)).toThrow(ValidationError)
  })

  it("names entities with their namespace", () => {
    expect(governanceEntityKey({ name: "orders" })).toBe("orders")
    expect(governanceEntityKey({ name: "orders", namespace: "shop" })).toBe("shop:orders")
  })
})

/** Rows in memory; `referenced` ids refuse deletion the way a foreign key does. */
function memory(data: Record<string, Row[]>, referenced: ReadonlySet<string> = new Set()) {
  const match = (row: Row, node: PredicateNode | undefined): boolean => {
    if (node === undefined) return true
    const n = node as { kind: string; filters?: PredicateNode[]; field?: string; op?: string; value?: unknown }
    if (n.kind === "and") return n.filters!.every((filter) => match(row, filter))
    const value = row[n.field!] as string
    if (n.op === "eq") return value === n.value
    if (n.op === "gt") return value > (n.value as string)
    if (n.op === "lt") return value < (n.value as string)
    throw new Error(`unsupported ${n.op}`)
  }
  const calls: { method: string; args: unknown[] }[] = []
  const provider = {
    dialect: "memory", capabilities: {},
    repository: (entity: EntityDescriptor<Row>) => {
      const rows = () => (data[entity.name] ??= [])
      const byId = (id: unknown) => rows().find((row) => row.id === id)
      return {
        async findById(id: string) { return byId(id) ? { ...byId(id)! } : null },
        async findMany(options: { filter?: PredicateNode; pagination?: { pageSize: number } }) {
          return { rows: rows().filter((row) => match(row, options.filter)).sort((a, b) => String(a.id).localeCompare(String(b.id))).slice(0, options.pagination?.pageSize ?? 100).map((row) => ({ ...row })) }
        },
        async insert(row: Row) { rows().push({ ...row }); return { ...row } },
        async deleteWhere(filter: PredicateNode) {
          const before = rows().length
          for (let index = before - 1; index >= 0; index -= 1) {
            if (!match(rows()[index]!, filter)) continue
            if (referenced.has(rows()[index]!.id as string)) throw new BusinessRuleError("Referenced record not found")
            rows().splice(index, 1)
          }
          return { deletedCount: before - rows().length }
        },
        async updateOneWhere(filter: PredicateNode, patch: Row) {
          const row = rows().find((candidate) => match(candidate, filter))
          if (row) Object.assign(row, patch)
          return { updatedCount: row ? 1 : 0 }
        },
        async update(id: string, patch: Row, options?: unknown) { calls.push({ method: "update", args: [id, patch, options] }); Object.assign(byId(id)!, patch); return { ...byId(id)! } },
        async delete(id: string, options?: unknown) {
          calls.push({ method: "delete", args: [id, options] })
          if (referenced.has(id)) throw new BusinessRuleError("Referenced record not found")
          const index = rows().findIndex((row) => row.id === id)
          if (index < 0) throw new NotFoundError("gone")
          rows().splice(index, 1)
        },
        updateManyWhere: async () => 0,
      }
    },
  } as unknown as PersistenceProvider
  return { provider, calls, data }
}

const orders: EntityDescriptor<Row> = { ...base, governance: declare({ subject, personalFields: { email: { fixed: "removed" }, note: "null", secret: "destroy-key" } }) }
const carts = { name: "carts", primaryKey: "id", tenantField: "tenantId", fields, deleteStrategy: "occ-soft", activeRowFilter: { kind: "and", filters: [] }, deletedAtField: "deletedAt",
  governance: { subject, retention: { after: "closedAt", days: 30, action: "delete" as const }, personalFields: { customerId: "delete" as const, note: "null" as const } } } as unknown as EntityDescriptor<Row>
const entities = [{ entity: orders }, { entity: carts }]
const order = (id: string, customerId = "c1"): Row => ({ id, tenantId: "t1", version: 3, customerId, email: "e@x", note: "n", secret: "s", deletedAt: null })
const cart = (id: string, closedAt = "2020-01-01T00:00:00.000Z", customerId = "c1"): Row => ({ id, tenantId: "t1", customerId, note: "n", closedAt })

describe("governed entities", () => {
  it("sees soft-deleted rows and deletes them for good, keeping the hold declaration", () => {
    const [, governed] = governedEntities(entities)
    expect(governed!.descriptor).not.toHaveProperty("activeRowFilter")
    expect(governed!.descriptor).not.toHaveProperty("deletedAtField")
    expect(governed!.descriptor).not.toHaveProperty("deleteStrategy")
    expect(governed!.descriptor.governance).toBe(carts.governance)
    expect(governedEntities([{ entity: { ...carts, deleteStrategy: "forbidden" } }])[0]!.descriptor.deleteStrategy).toBe("forbidden")
    expect(() => governedEntities([{ entity: base }])).toThrow(/no governance declaration/)
    expect(governedEntities([{ entity: { ...orders, primaryKey: undefined } as never }])[0]!.primaryKey).toBe("id")
  })

  it("patches only what still holds a value", () => {
    const [governed] = governedEntities(entities)
    expect(anonymizingPatch(governed!, order("o1"))).toEqual({ email: "removed", note: null })
    expect(anonymizingPatch(governed!, { ...order("o1"), email: "removed", note: null })).toEqual({})
    expect(deletesRow(governed!)).toBe(false)
    expect(deletesRow(governedEntities(entities)[1]!)).toBe(true)
    expect(rowHeld([{ target: { kind: "subject", subjectType: "customer", subjectId: "c1" } }] as never, governed!, order("o1"))).toBe(true)
    expect(rowHeld([{ target: { kind: "subject", subjectType: "customer", subjectId: "null" } }] as never, governed!, { ...order("o1"), customerId: null })).toBe(false)
  })
})

const caller = context("officer")
const input = { subjectType: "customer", subjectId: "c1", reason: "asked" }

function governance(options: Partial<Parameters<typeof createGovernanceManagement>[0]> = {}) {
  const backing = createMemory()
  const provider = backing.persistence as never
  const holds = createInMemoryLegalHoldStore(provider)
  const requests = createInMemoryGovernanceRequestStore(provider)
  const management = createGovernanceManagement({ provider, holds, requests, environment: environment(backing), authorize: () => true, ...options })
  return { backing, holds, requests, management }
}

function setup(data: Record<string, Row[]>, referenced?: ReadonlySet<string>) {
  const store = memory(data, referenced)
  return { ...store, ...governance(), persistence: () => store.provider }
}

describe("management with a restricted principal", () => {
  const restricted = (operations: readonly string[]): typeof caller => {
    const principal = { ...caller.identity.actor, kind: "service" as const, authentication: { ...caller.identity.actor.authentication!, method: "xonava-api-key", restriction: { keyId: "key-1", operations, actions: [] } } }
    const identity = { actor: principal, subject: principal }
    return { ...caller, identity, authority: { ...caller.authority, identity } } as typeof caller
  }

  it("refuses a key that was not granted the governance operation, whatever the application's authorizer says", async () => {
    const t = governance()
    await expect(t.management.requestErasure(restricted(["invoice.void"]), input)).rejects.toThrow("operation:xonava.governance.erase")
    await expect(t.management.requestErasure(restricted(["xonava.governance.erase"]), input)).resolves.toMatchObject({ state: "requested" })
  })
})

describe("erasure", () => {
  it("applies each declared action, scrubs before and after, retires caches, destroys the key and audits counts only", async () => {
    const t = setup({ orders: [order("o1"), order("o2", "c2")], carts: [cart("k1"), cart("k2")] }, new Set(["k2"]))
    const scrubs: { resources: unknown; terms: readonly string[] }[] = []
    const retired: unknown[] = []
    const reports: GovernanceRequest[] = []
    const keyStore = createInMemorySubjectKeyStore()
    const keys = createSubjectKeys(keyStore, {} as never)
    const erasure = createSubjectErasure({
      entities, persistence: t.persistence, holds: t.holds, requests: t.requests, keys, now: () => new Date(5),
      scrubber: { scrub: async (request) => { scrubs.push(request); return { audit: 1 } } },
      invalidate: async (...args) => { retired.push(args) },
      audit: async (request) => { reports.push(request) },
    })
    const request = await t.management.requestErasure(caller, input)
    const done = await erasure.run("t1", request.id)
    expect(done).toMatchObject({ state: "completed", updatedAt: new Date(5), progress: { keyDestroyed: true, frameworkScrubbed: true, exportObjectsDeleted: 0, framework: { audit: 5 }, entities: { orders: { anonymized: 1, deleted: 0, unchanged: 0 }, carts: { deleted: 1, anonymized: 1, unchanged: 0 } } } })
    expect(t.data.orders).toEqual([{ ...order("o1"), email: "removed", note: null }, order("o2", "c2")])
    expect(t.data.carts).toEqual([{ ...cart("k2"), note: null }])
    expect(t.calls[0]).toEqual({ method: "update", args: ["o1", { email: "removed", note: null }, { optimisticConcurrency: { expectedVersion: 3 } }] })
    expect(scrubs[0]).toEqual({ tenantId: "t1", resources: [{ type: "orders", id: "o1" }], terms: ["o1"] })
    expect(scrubs.at(-1)).toEqual({ tenantId: "t1", resources: [{ type: "customer", id: "c1" }], terms: ["c1"] })
    expect(retired).toEqual([["t1", "orders", ["o1"]], ["t1", "carts", ["k1", "k2"]]])
    expect(await keyStore.get("t1", "customer", "c1")).toMatchObject({ wrapped: null })
    expect(reports.map((report) => report.state)).toEqual(["completed"])
    expect(await erasure.step("t1", request.id)).toEqual(done)
  })

  it("pages in batches and stops at the step limit", async () => {
    const t = setup({ orders: Array.from({ length: ERASURE_BATCH + 1 }, (_, index) => order(`o${String(index).padStart(3, "0")}`)) })
    const erasure = createSubjectErasure({ scrubber: null, entities: [{ entity: orders }], persistence: t.persistence, holds: t.holds, requests: t.requests, keys: createSubjectKeys(createInMemorySubjectKeyStore(), {} as never), audit: async () => {} })
    const request = await t.management.requestErasure(caller, input)
    expect(await erasure.run("t1", request.id, 1)).toMatchObject({ state: "running", progress: { step: 0, after: `o0${ERASURE_BATCH - 1}` } })
    expect((await erasure.step("t1", request.id)).progress).toMatchObject({ step: 1, entities: { orders: { anonymized: ERASURE_BATCH + 1 } } })
    expect((await erasure.step("t1", request.id)).state).toBe("completed")
  })

  it("blocks on a hold that covers the subject or a row, and fails closed without keys for destroy-key", async () => {
    const t = setup({ orders: [order("o1")] })
    const erasure = createSubjectErasure({ scrubber: null, entities: [{ entity: orders }], persistence: t.persistence, holds: t.holds, requests: t.requests, audit: async () => {} })
    const request = await t.management.requestErasure(caller, input)
    const subjectHold = await t.management.placeHold(caller, { target: { kind: "subject", subjectType: "customer", subjectId: "c1" }, reason: "case" })
    expect(await erasure.run("t1", request.id)).toMatchObject({ state: "blocked", progress: { detail: `hold ${subjectHold.id}` } })
    await t.management.releaseHold(caller, { id: subjectHold.id, reason: "r" })
    const rowHold = await t.management.placeHold(caller, { target: { kind: "resource", entity: "orders", id: "o1" }, reason: "case" })
    expect(await erasure.run("t1", request.id)).toMatchObject({ state: "blocked", progress: { detail: "a hold covers a row" } })
    expect(t.data.orders).toEqual([order("o1")])
    await t.management.releaseHold(caller, { id: rowHold.id, reason: "r" })
    expect(await erasure.run("t1", request.id)).toMatchObject({ state: "failed", progress: { detail: "ValidationError" } })
    await expect(erasure.step("t2", request.id)).rejects.toThrow(NotFoundError)
  })

  it("keeps running after a concurrent write and records other failures by class", async () => {
    const t = setup({ orders: [order("o1")] })
    let error: Error | undefined = new ConflictError("busy")
    const erasure = createSubjectErasure({ entities: [{ entity: orders }], persistence: t.persistence, holds: t.holds, requests: t.requests, audit: async () => {}, scrubber: { scrub: async () => { if (error) throw error; return {} } } })
    const request = await t.management.requestErasure(caller, input)
    expect((await erasure.step("t1", request.id)).state).toBe("running")
    error = new TypeError("secret value")
    const failed = await erasure.step("t1", request.id)
    expect(failed).toMatchObject({ state: "failed", progress: { detail: "TypeError" } })
    expect(JSON.stringify(failed)).not.toContain("secret value")
  })

  it("leaves a referenced row with nothing to anonymize as a failure", async () => {
    const entity = { ...carts, governance: { subject, personalFields: { customerId: "delete" as const } } }
    const t = setup({ carts: [cart("k1")] }, new Set(["k1"]))
    const erasure = createSubjectErasure({ scrubber: null, entities: [{ entity }], persistence: t.persistence, holds: t.holds, requests: t.requests, audit: async () => {} })
    const request = await t.management.requestErasure(caller, input)
    expect(await erasure.run("t1", request.id)).toMatchObject({ state: "failed", progress: { detail: "BusinessRuleError" } })
  })

  it("does not return a stale result when another worker moved the request", async () => {
    const t = setup({})
    const requests = { ...t.requests, update: async () => false }
    const erasure = createSubjectErasure({ scrubber: null, entities: [], persistence: t.persistence, holds: t.holds, requests, audit: async () => { throw new Error("must not audit") } })
    const request = await t.management.requestErasure(caller, input)
    expect(await erasure.step("t1", request.id)).toEqual(request)
    expect(request.progress).toEqual(emptyErasureProgress())
  })
})

describe("business retention", () => {
  const now = () => new Date("2026-06-01T00:00:00.000Z")
  it("walks every tenant within the limit, counts first, skips held rows and audits counts", async () => {
    const t = setup({ carts: [cart("k1"), cart("k2"), cart("k3", undefined, "c9"), cart("k4", "2026-05-30T00:00:00.000Z")] })
    const summaries: unknown[] = []
    const [prune, ...rest] = createBusinessRetentionPrunes({ entities, persistence: t.persistence, holds: t.holds, tenants: async () => ["t1"], audit: async (s) => { summaries.push(s) }, now })
    expect(rest).toEqual([])
    expect(prune).toMatchObject({ name: "governance.retention.carts", limit: 100 })
    await t.management.placeHold(caller, { target: { kind: "subject", subjectType: "customer", subjectId: "c9" }, reason: "case" })
    expect(await prune!.count!(10)).toMatchObject({ count: 2 })
    expect(await prune!.count!(1)).toMatchObject({ count: 1 })
    expect(await prune!.run(1)).toEqual({ deleted: 1 })
    expect(await prune!.run(10)).toEqual({ deleted: 1 })
    expect(await prune!.run(10)).toEqual({ deleted: 0 })
    expect(t.data.carts!.map((row) => row.id)).toEqual(["k3", "k4"])
    expect(summaries).toEqual([
      { tenantId: "t1", entity: "carts", deleted: 1, anonymized: 0, held: 0 },
      { tenantId: "t1", entity: "carts", deleted: 1, anonymized: 0, held: 1 },
      { tenantId: "t1", entity: "carts", deleted: 0, anonymized: 0, held: 1 },
    ])
  })

  it("anonymizes for the erase action, pages past held rows, and stops on abort", async () => {
    const entity = { ...carts, governance: { subject, retention: { after: "closedAt", days: 30, action: "erase" as const }, personalFields: { note: "null" as const } } }
    const t = setup({ carts: Array.from({ length: 60 }, (_, index) => cart(`k${String(index).padStart(2, "0")}`, undefined, index < 55 ? "c9" : "c1")) })
    const summaries: unknown[] = []
    const [prune] = createBusinessRetentionPrunes({ entities: [{ entity }], persistence: t.persistence, holds: t.holds, tenants: async () => ["t1"], audit: async (s) => { summaries.push(s) }, now }, 7)
    expect(prune!.limit).toBe(7)
    await t.management.placeHold(caller, { target: { kind: "subject", subjectType: "customer", subjectId: "c9" }, reason: "case" })
    expect(await prune!.run(7, { signal: AbortSignal.abort() })).toEqual({ deleted: 0 })
    expect(await prune!.run(7)).toEqual({ deleted: 5 })
    expect(summaries).toEqual([{ tenantId: "t1", entity: "carts", deleted: 0, anonymized: 5, held: 55 }])
    expect(await prune!.count!(100)).toMatchObject({ count: 5 })
    for (const limit of [0, 1.5]) expect(() => createBusinessRetentionPrunes({} as never, limit)).toThrow(/positive integer/)
  })
})

describe("a row that stops being due after the sweep read it", () => {
  it.each(["delete", "erase"] as const)("is left alone by the %s action", async (action) => {
    const entity = { ...carts, governance: { subject, retention: { after: "closedAt", days: 30, action }, personalFields: { note: "null" as const } } }
    const t = setup({ carts: [cart("k1")] })
    // The hold read sits between the sweep's read and its write: the date moves there.
    const move = () => { t.data.carts![0]!.closedAt = "2099-01-01T00:00:00.000Z" }
    const holds = { ...t.holds, active: async (tenantId: string) => { move(); return t.holds.active(tenantId) }, shield: <T>(tenantId: string, work: (current: readonly LegalHold[]) => Promise<T>) => { move(); return t.holds.shield(tenantId, work) } }
    const [prune] = createBusinessRetentionPrunes({ entities: [{ entity }], persistence: t.persistence, holds, tenants: async () => ["t1"], audit: async () => {} })
    expect(await prune!.run(10)).toEqual({ deleted: 0 })
    expect(t.data.carts).toEqual([{ ...cart("k1"), closedAt: "2099-01-01T00:00:00.000Z" }])
  })
})

describe("erasure and the subject's exports", () => {
  const objects = () => {
    const stored = new Set<string>()
    return { stored, store: { put: async (o: { key: string }) => { stored.add(o.key); return o }, delete: async ({ key }: { key: string }) => stored.delete(key) } as never }
  }
  const make = (t: ReturnType<typeof setup>, store?: never) => createSubjectErasure({ entities: [{ entity: orders }], persistence: t.persistence, holds: t.holds, requests: t.requests, keys: createSubjectKeys(createInMemorySubjectKeyStore(), {} as never), scrubber: null, audit: async () => {}, ...(store ? { objects: store } : {}) })

  it("requires the scrubber to be stated", () => {
    expect(() => createSubjectErasure({} as never)).toThrow(ConfigurationError)
  })

  it("removes finished and unfinished exports, records it, and needs the object store to", async () => {
    const t = setup({ orders: Array.from({ length: EXPORT_PAGE + 1 }, (_, index) => order(`o${String(index).padStart(3, "0")}`)) })
    const o = objects()
    const exporter = createSubjectExport({ entities: [{ entity: orders }], persistence: t.persistence, requests: t.requests, objects: o.store })
    const done = await t.management.requestExport(caller, { ...input, full: true })
    await exporter.run("t1", done.id)
    const running = await t.management.requestExport(caller, { ...input, full: true })
    await exporter.step("t1", running.id)
    // A part written by a step that stopped before recording it.
    o.stored.add(`governance-exports/t1/${running.id}/00001.ndjson`)
    const request = await t.management.requestErasure(caller, input)
    expect(await make(t).run("t1", request.id)).toMatchObject({ state: "failed", progress: { detail: "ValidationError" } })
    const erased = await make(t, o.store).run("t1", request.id)
    expect(erased).toMatchObject({ state: "completed", progress: { exportObjectsDeleted: 5, frameworkScrubbed: false } })
    expect([...o.stored]).toEqual([])
    expect(await t.requests.get("t1", done.id)).toMatchObject({ state: "completed", progress: { parts: [] } })
    expect(await t.requests.get("t1", running.id)).toMatchObject({ state: "failed" })
    expect(await exporter.step("t1", running.id)).toMatchObject({ state: "failed", progress: { detail: "subject erasure requested" } })
    expect([...o.stored]).toEqual([])
  })

  it("removes what an export step wrote while the erasure was being requested", async () => {
    const t = setup({ orders: [order("o1")] })
    const o = objects()
    const request = await t.management.requestExport(caller, { ...input, full: true })
    const racing = { put: async (object: { key: string }) => { o.stored.add(object.key); await t.management.requestErasure(caller, input); return object }, delete: async ({ key }: { key: string }) => o.stored.delete(key) } as never
    const exporter = createSubjectExport({ entities: [{ entity: orders }], persistence: t.persistence, requests: t.requests, objects: racing })
    expect(await exporter.step("t1", request.id)).toMatchObject({ state: "failed" })
    expect([...o.stored]).toEqual([])
  })
})

describe("export", () => {
  const objects = () => {
    const stored = new Map<string, string>()
    return { stored, store: { put: async (o: { key: string; body: Uint8Array; contentLength: number }) => { expect(o.contentLength).toBe(o.body.byteLength); stored.set(o.key, new TextDecoder().decode(o.body)); return o }, delete: async ({ key }: { key: string }) => stored.delete(key) } as never }
  }

  it("writes paged parts with their hashes and a manifest, then removes them after expiry unless held", async () => {
    const t = setup({ orders: Array.from({ length: EXPORT_PAGE + 1 }, (_, index) => order(`o${String(index).padStart(3, "0")}`)) })
    const o = objects()
    let time = new Date("2026-01-01T00:00:00.000Z")
    const exporter = createSubjectExport({ entities: [{ entity: orders }], persistence: t.persistence, requests: t.requests, objects: o.store, now: () => time })
    const management = createGovernanceManagement({ provider: t.backing.persistence as never, holds: t.holds, requests: t.requests, environment: environment(t.backing, () => time), authorize: () => true, exportTtlMs: 1000 })
    const request = await management.requestExport(caller, { ...input, full: true })
    const done = await exporter.run("t1", request.id)
    const manifest = JSON.parse(o.stored.get(`governance-exports/t1/${request.id}/manifest.json`)!)
    expect(manifest).toMatchObject({ requestId: request.id, subjectType: "customer", full: true, expiresAt: "2026-01-01T00:00:01.000Z", entities: [{ entity: "orders", rows: EXPORT_PAGE + 1 }], exclusions: [] })
    expect(manifest.parts.map((part: { rows: number }) => part.rows)).toEqual([EXPORT_PAGE, 1])
    const second = o.stored.get(manifest.parts[1].key)!
    expect(second).toBe(`${JSON.stringify(order(`o${EXPORT_PAGE}`))}\n`)
    const digest = [...new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(second)))].map((b) => b.toString(16).padStart(2, "0")).join("")
    expect(manifest.parts[1].sha256).toBe(digest)
    expect(await exporter.step("t1", request.id)).toEqual(done)
    expect(await exporter.expire("t1", request.id, t.holds)).toBe(0)
    time = new Date("2026-01-01T00:00:01.000Z")
    const hold = await management.placeHold(caller, { target: { kind: "subject", subjectType: "customer", subjectId: "c1" }, reason: "case" })
    expect(await exporter.expire("t1", request.id, t.holds)).toBe(0)
    await management.releaseHold(caller, { id: hold.id, reason: "r" })
    expect(await exporter.expire("t1", request.id, t.holds)).toBe(3)
    expect(o.stored.size).toBe(0)
  })

  it("needs the view unless full, leaves hidden rows out, and refuses another kind of request", async () => {
    const t = setup({ orders: [order("o1"), order("o2")] })
    const o = objects()
    const exporter = createSubjectExport({ entities: [{ entity: orders }], persistence: t.persistence, requests: t.requests, objects: o.store })
    const request = await t.management.requestExport(caller, input)
    await expect(exporter.step("t1", request.id)).rejects.toThrow(ForbiddenError)
    const done = await exporter.run("t1", request.id, async (_, row) => (row.id === "o1" ? null : { id: row.id }))
    expect([...o.stored.entries()].filter(([key]) => key.endsWith(".ndjson")).map(([, text]) => text)).toEqual(['{"id":"o2"}\n'])
    expect(done.state).toBe("completed")
    const hidden = await t.management.requestExport(caller, input)
    await exporter.run("t1", hidden.id, () => null)
    expect([...o.stored.keys()].filter((key) => key.includes(hidden.id))).toHaveLength(1)
    const erasure = await t.management.requestErasure(caller, input)
    await expect(exporter.step("t1", erasure.id)).rejects.toThrow(NotFoundError)
  })
})

describe("management", () => {
  const hold = { target: { kind: "tenant" } as const, reason: "why" }
  const records = (t: ReturnType<typeof governance>) => t.backing.audit().map((record) => [record.action, record.actor.id, record.resourceId])

  it("asks for the right action, takes tenant and actor from the context, and audits with the reason", async () => {
    const asked: GovernanceAction[] = []
    let ids = 0
    const t = governance({ authorize: ({ action }) => { asked.push(action); return true }, newId: () => `g-${++ids}` })
    const placed = await t.management.placeHold(caller, { ...hold, tenantId: "other", actorId: "forged" } as never)
    expect(placed).toMatchObject({ tenantId: "t1", placedBy: "officer" })
    expect(await t.management.listHolds(caller)).toEqual([placed])
    expect(await t.management.listHolds(context("officer", { tenantId: "t2" }))).toEqual([])
    expect(await t.management.releaseHold(caller, { id: placed.id, reason: "done" })).toMatchObject({ releaseReason: "done", releasedBy: "officer" })
    expect(await t.holds.active("t1")).toEqual([])
    const request = await t.management.requestExport(caller, input)
    expect(request).toMatchObject({ state: "requested", revision: 1, tenantId: "t1", requestedBy: "officer", progress: { step: 0, full: false, parts: [] } })
    expect(request.expiresAt!.getTime() - request.createdAt.getTime()).toBe(7 * 86_400_000)
    expect(await t.management.getRequest(caller, request.id)).toEqual(request)
    expect((await t.management.requestExport(caller, { ...input, full: true })).progress).toMatchObject({ full: true })
    expect(asked).toEqual(["governance.hold.place", "governance.hold.read", "governance.hold.read", "governance.hold.release", "governance.export", "governance.export", "governance.export.full"])
    expect(records(t)).toEqual([["governance.hold.place", "officer", placed.id], ["governance.hold.release", "officer", placed.id], ["governance.export", "officer", request.id], ["governance.export.full", "officer", expect.any(String)]])
    expect(t.backing.audit().map((record) => record.newValue)).toEqual([{ kind: "tenant", reason: "why" }, { kind: "tenant", reason: "done" }, { kind: "export", subjectType: "customer", reason: "asked" }, { kind: "export", subjectType: "customer", reason: "asked" }])
    expect(GOVERNANCE_ACTIONS).toHaveLength(6)
    expect(governanceOperationKey("governance.erase")).toBe("xonava.governance.erase")
  })

  it("writes no hold, release or request when the audit record cannot be written", async () => {
    const t = governance()
    const placed = await t.management.placeHold(caller, hold)
    const failing = createMemory()
    const broken = { ...(t.backing.persistence as object), executeSemanticAtomicBatch: async (commands: { kind: string }[]) => {
      // The batch is all or nothing: a refused audit command refuses the row with it.
      if (commands.some((command) => command.kind === "audit")) throw new Error("audit unavailable")
      return (t.backing.persistence as unknown as SemanticAtomicBatchProvider).executeSemanticAtomicBatch(commands as never)
    } }
    const management = createGovernanceManagement({ provider: broken as never, holds: t.holds, requests: t.requests, environment: environment(failing), authorize: () => true })
    await expect(management.placeHold(caller, hold)).rejects.toThrow()
    await expect(management.releaseHold(caller, { id: placed.id, reason: "r" })).rejects.toThrow()
    await expect(management.requestErasure(caller, input)).rejects.toThrow()
    expect(await t.holds.active("t1")).toEqual([placed])
    expect(t.backing.rows("xonavaGovernanceRequest")).toEqual([])
  })

  it("refuses a wrong tenant, a platform scope and anything but true", async () => {
    const t = governance()
    const placed = await t.management.placeHold(caller, hold)
    await expect(t.management.releaseHold(context("officer", { tenantId: "t2" }), { id: placed.id, reason: "r" })).rejects.toThrow(NotFoundError)
    const request = await t.management.requestErasure(caller, input)
    await expect(t.management.getRequest(context("officer", { tenantId: "t2" }), request.id)).rejects.toThrow(NotFoundError)
    await expect(t.management.listHolds(context("officer", { platform: true }))).rejects.toThrow(/inside one tenant/)
    const deny = governance({ authorize: () => "yes" as never })
    for (const call of [() => deny.management.placeHold(caller, hold), () => deny.management.listHolds(caller), () => deny.management.requestExport(caller, input)]) await expect(call()).rejects.toThrow(ForbiddenError)
    expect(deny.backing.audit().filter((record) => record.action.startsWith("governance."))).toEqual([])
    expect(() => governance({ authorize: undefined as never })).toThrow(ConfigurationError)
    for (const bad of [{ subjectType: "" }, { subjectId: "x".repeat(1001) }, { reason: "" }]) await expect(t.management.requestErasure(caller, { ...input, ...bad })).rejects.toThrow(ValidationError)
    await expect(t.management.releaseHold(caller, { id: "none", reason: "r" })).rejects.toThrow(NotFoundError)
  })
})

describe("subject keys", () => {
  const source = () => { const key = { id: "k1", material: new Uint8Array(32).fill(3) }; return { currentKey: async () => key, keyById: async () => key } }
  const ref = { tenantId: "t1", subjectType: "customer", subjectId: "c1" }

  it("round-trips, binds the ciphertext to its subject, and never makes a second key after destruction", async () => {
    const store = createInMemorySubjectKeyStore()
    const keys = createSubjectKeys(store, source())
    const sealed = await keys.encrypt(ref, "value")
    expect(sealed.startsWith(SUBJECT_ENVELOPE_PREFIX)).toBe(true)
    expect(sealed).not.toContain("value")
    expect(await keys.encrypt(ref, "value")).not.toBe(sealed)
    // A decoder drops a leading byte order mark unless told otherwise.
    expect(await keys.decrypt(ref, await keys.encrypt(ref, "\uFEFFvalue"))).toBe("\uFEFFvalue")
    expect(await keys.decrypt(ref, sealed)).toBe("value")
    const other = { ...ref, subjectId: "c2" }
    await keys.encrypt(other, "x")
    await expect(keys.decrypt(other, sealed)).rejects.toThrow()
    await expect(keys.decrypt({ ...ref, subjectId: "none" }, sealed)).rejects.toThrow(/no data key/)
    await expect(keys.decrypt(ref, "plain")).rejects.toThrow(/Not a subject-encrypted/)
    await expect(keys.decrypt(ref, `${SUBJECT_ENVELOPE_PREFIX}abc`)).rejects.toThrow(/Not a subject-encrypted/)
    await keys.destroy(ref)
    expect(await keys.decrypt(ref, sealed)).toBe(ERASED)
    expect(isErasedValue(ERASED)).toBe(true)
    expect(isErasedValue({ erased: true })).toBe(false)
    await expect(keys.encrypt(ref, "again")).rejects.toThrow(SubjectKeyDestroyedError)
    await expect(createSubjectKeys(store, source()).encrypt(ref, "again")).rejects.toThrow(/destroyed/)
  })

  it("encrypts destroy-key fields through the persistence wrapper and refuses other methods", async () => {
    const t = setup({})
    const keys = createSubjectKeys(createInMemorySubjectKeyStore(), source())
    const wrapped = withSubjectKeys(t.provider, "t1", keys)
    expect(wrapped.dialect).toBe("memory")
    const repository = wrapped.repository(orders as never) as unknown as Record<string, (...args: unknown[]) => Promise<never>>
    expect(await repository.insert!(order("o1"))).toMatchObject({ secret: "s", email: "e@x" })
    expect(t.data.orders![0]!.secret).toMatch(/^xsub1\./)
    expect(await repository.findById!("o1")).toMatchObject({ secret: "s" })
    expect((await repository.findMany!({}) as { rows: Row[] }).rows[0]).toMatchObject({ secret: "s" })
    expect(await repository.findById!("none")).toBeNull()
    expect(await repository.update!("o1", { secret: "t" })).toMatchObject({ secret: "t" })
    await expect(repository.update!("none", { secret: "t" })).rejects.toThrow(/row not found/)
    await expect(repository.update!("o1", { secret: ERASED })).rejects.toThrow(/cannot be written back/)
    await expect(repository.insert!({ ...order("o2"), customerId: null })).rejects.toThrow(/needs "customerId"/)
    await expect(repository.updateManyWhere!()).rejects.toThrow(/not offered/)
    expect((repository as unknown as { then?: unknown }).then).toBeUndefined()
    expect(repository.bulkInsert).toBeUndefined()
    await keys.destroy(ref)
    expect(await repository.findById!("o1")).toMatchObject({ secret: ERASED })
    await repository.delete!("o1")
    const plain = wrapped.repository(carts as never) as unknown as { updateManyWhere(): Promise<number> }
    expect(await plain.updateManyWhere()).toBe(0)
    expect(LegalHoldError.prototype).toBeInstanceOf(ConflictError)
  })
})

const noteOnly = (action: "delete" | "erase") => ({ ...carts, governance: { subject, retention: { after: "closedAt", days: 30, action }, personalFields: { note: "null" as const } } })
const carts60 = (count: number) => Array.from({ length: count }, (_, index) => cart(`k${String(index).padStart(3, "0")}`))

describe("acting on one row", () => {
  const [governed] = governedEntities([{ entity: noteOnly("delete") }])
  const still = Predicate.eq("note", "n")
  /** The persistence of `setup` with repository methods replaced. */
  const failing = (t: ReturnType<typeof setup>, methods: Record<string, () => Promise<never>>) =>
    ({ repository: (entity: never) => ({ ...(t.provider.repository(entity) as object), ...methods }) }) as unknown as PersistenceProvider
  const reject = (error: unknown) => async (): Promise<never> => { throw error }
  const run = (error: unknown, action: "delete" | "anonymize" = "delete", rows = governed!) => {
    const t = setup({ carts: [cart("k1")] })
    const method = action === "delete" ? "deleteWhere" : "updateOneWhere"
    return { t, outcome: actOnRow(failing(t, { [method]: reject(error) }), t.holds, "t1", rows, cart("k1"), action, still) }
  }

  it.each<[string, unknown]>([
    ["a conflict", new ConflictError("x")],
    ["a business rule", new BusinessRuleError("x")],
    ["a PostgreSQL code", { code: "23503" }],
    ["a MySQL number", { errno: 1451 }],
    ["a message", new Error("FOREIGN KEY constraint failed")],
    ["a wrapped cause", { cause: { cause: { cause: { cause: { code: "23503" } } } } }],
  ])("anonymizes a row whose delete is refused by %s", async (_, error) => {
    const { t, outcome } = run(error)
    expect(await outcome).toBe("anonymized")
    expect(t.data.carts).toEqual([{ ...cart("k1"), note: null }])
  })

  it.each<[string, unknown]>([
    ["an unrelated error", new TypeError("boom")],
    ["another code", { code: "23505", errno: 1062 }],
    ["a cause too deep", { cause: { cause: { cause: { cause: { cause: { code: "23503" } } } } } }],
  ])("passes on %s", async (_, error) => {
    const { t, outcome } = run(error)
    await expect(outcome).rejects.toBe(error)
    expect(t.data.carts).toEqual([cart("k1")])
  })

  it("reads what the repository says about a hold or a missing row", async () => {
    expect(await run(new LegalHoldError("carts")).outcome).toBe("held")
    expect(await run(new NotFoundError("x")).outcome).toBe("unchanged")
    expect(await run(new NotFoundError("x"), "anonymize").outcome).toBe("unchanged")
    const other = new TypeError("boom")
    await expect(run(other, "anonymize").outcome).rejects.toBe(other)
  })

  it("keeps the refusal when the declared actions remove no value in place", async () => {
    const [deleting] = governedEntities([{ entity: { ...carts, governance: { subject, personalFields: { customerId: "delete" as const } } } }])
    const error = new ConflictError("referenced")
    await expect(run(error, "delete", deleting).outcome).rejects.toBe(error)
    const [fixed] = governedEntities([{ entity: { ...carts, governance: { subject, personalFields: { note: { fixed: "gone" } } } } }])
    expect(await run(error, "delete", fixed).outcome).toBe("anonymized")
  })

  it("writes nothing when nothing is left to change, and versions only versioned entities", async () => {
    const t = setup({ carts: [{ ...cart("k1"), note: null }], orders: [order("o1")] })
    expect(await actOnRow(t.provider, t.holds, "t1", governed!, { ...cart("k1"), note: null }, "anonymize", still)).toBe("unchanged")
    await actOnRow(t.provider, t.holds, "t1", governed!, cart("k1"), "delete")
    const [versioned] = governedEntities(entities)
    await actOnRow(t.provider, t.holds, "t1", versioned!, order("o1"), "delete")
    expect(t.calls).toEqual([{ method: "delete", args: ["k1", {}] }, { method: "delete", args: ["o1", { optimisticConcurrency: { expectedVersion: 3 } }] }])
    expect(await actOnRow(t.provider, t.holds, "t1", governed!, cart("k1"), "delete")).toBe("unchanged")
  })

  it("reads one keyset page in primary key order", async () => {
    const asked: unknown[] = []
    const persistence = { repository: () => ({ findMany: async (options: unknown) => { asked.push(options); return { rows: [] } } }) } as unknown as PersistenceProvider
    await rowsAfter(persistence, governed!, still, undefined, 7)
    await rowsAfter(persistence, governed!, still, "k1", 7)
    const page = { sort: [{ field: "id", direction: "asc" }], pagination: { kind: "offset", page: 1, pageSize: 7 } }
    expect(asked).toEqual([{ ...page, filter: still }, { ...page, filter: { kind: "and", filters: [still, Predicate.gt("id", "k1")] } }])
  })
})

describe("business retention budgets and reports", () => {
  const now = () => new Date("2026-06-01T00:00:00.000Z")
  const prunes = (t: ReturnType<typeof setup>, action: "delete" | "erase", tenants: string[], extra: { persistence?: (tenantId: string) => PersistenceProvider; limit?: number } = {}) => {
    const summaries: unknown[] = []
    const [prune] = createBusinessRetentionPrunes({ entities: [{ entity: noteOnly(action) }], persistence: extra.persistence ?? t.persistence, holds: t.holds, tenants: async () => tenants, audit: async (s) => { summaries.push(s) }, now }, extra.limit ?? 1)
    return { prune: prune!, summaries }
  }

  it("deletes for the delete action even when no field says so, and accepts a limit of one", async () => {
    const t = setup({ carts: [cart("k1")] })
    const { prune, summaries } = prunes(t, "delete", ["t1"])
    expect(await prune.run(10)).toEqual({ deleted: 1 })
    expect(t.data.carts).toEqual([])
    expect(summaries).toEqual([{ tenantId: "t1", entity: "carts", deleted: 1, anonymized: 0, held: 0 }])
    expect(await prune.run(10)).toEqual({ deleted: 0 })
    expect(summaries).toHaveLength(1)
  })

  it("shares one budget across tenants and visits none once it is spent", async () => {
    const visited: string[] = []
    const stores = { t1: setup({ carts: carts60(1) }), t2: setup({ carts: carts60(5) }), t3: setup({ carts: carts60(1) }) }
    const { prune } = prunes(stores.t1, "erase", ["t1", "t2", "t3"], { persistence: (tenantId) => { visited.push(tenantId); return stores[tenantId as "t1"].provider } })
    expect(await prune.run(3)).toEqual({ deleted: 3 })
    expect(visited).toEqual(["t1", "t2"])
    expect(stores.t2.data.carts!.filter((row) => row.note === null)).toHaveLength(2)
  })

  it.each(["delete", "erase"] as const)("reads no further page once a %s sweep spent its budget", async (action) => {
    const t = setup({ carts: carts60(60) })
    let reads = 0
    const persistence = () => ({ repository: (entity: never) => { const real = t.provider.repository(entity) as unknown as { findMany(options: unknown): Promise<unknown> }; return { ...real, findMany: (options: unknown) => { reads += 1; return real.findMany(options) } } } }) as unknown as PersistenceProvider
    const { prune } = prunes(t, action, ["t1"], { persistence })
    expect(await prune.run(50)).toEqual({ deleted: 50 })
    expect(reads).toBe(1)
  })

  it("leaves rows that stopped being due out of the report", async () => {
    const t = setup({ carts: [cart("k1"), cart("k2")] })
    const persistence = () => ({ repository: (entity: never) => { const real = t.provider.repository(entity) as unknown as { deleteWhere(filter: PredicateNode): Promise<unknown> }; return { ...real, deleteWhere: async (filter: PredicateNode) => (JSON.stringify(filter).includes("k2") ? { deletedCount: 0 } : real.deleteWhere(filter)) } } }) as unknown as PersistenceProvider
    const { prune, summaries } = prunes(t, "delete", ["t1"], { persistence })
    expect(await prune.run(10)).toEqual({ deleted: 1 })
    expect(summaries).toStrictEqual([{ tenantId: "t1", entity: "carts", deleted: 1, anonymized: 0, held: 0 }])
  })

  it("counts past a full page to know that the cap was passed", async () => {
    const { prune } = prunes(setup({ carts: carts60(51) }), "delete", ["t1"])
    expect(await prune.count!(100)).toEqual(pruneCountOf(51, 100))
  })
})

describe("erasure decisions", () => {
  const make = (t: ReturnType<typeof setup>, options: Partial<Parameters<typeof createSubjectErasure>[0]> = {}) =>
    createSubjectErasure({ scrubber: null, entities: [{ entity: noteOnly("delete") }], persistence: t.persistence, holds: t.holds, requests: t.requests, audit: async () => {}, ...options })
  const request = (t: ReturnType<typeof setup>) => t.management.requestErasure(caller, input)
  const heldBy = (target: LegalHoldTarget): LegalHold => ({ id: "late", tenantId: "t1", target, reason: "case", placedBy: "u", placedAt: new Date(0) })
  /** Holds that only the shield sees, from its `from`th call: placed after the step's first check. */
  const late = (t: ReturnType<typeof setup>, target: LegalHoldTarget, from = 1) => {
    let calls = 0
    return { ...t.holds, shield: <T>(_: string, work: (active: readonly LegalHold[]) => Promise<T>) => work(++calls >= from ? [heldBy(target)] : []) }
  }

  it("starts with nothing done", () => {
    expect(emptyErasureProgress()).toStrictEqual({ step: 0, entities: {}, framework: {}, keyDestroyed: false, frameworkScrubbed: false, exportObjectsDeleted: 0 })
  })

  it("is blocked by a hold on any one of the subject's entities, and leaves other subject types and entities without one alone", async () => {
    const t = setup({ orders: [order("o1")], carts: [cart("k1")] })
    const staff = { ...carts, name: "staff", governance: { subject: { type: "staff", field: "customerId" } } } as never
    const kept = { ...carts, name: "logs", governance: {} } as never
    const erasure = make(t, { entities: [{ entity: staff }, { entity: kept }, { entity: orders }, { entity: noteOnly("delete") }], keys: createSubjectKeys(createInMemorySubjectKeyStore(), {} as never) })
    const asked = await request(t)
    const hold = await t.management.placeHold(caller, { target: { kind: "entity", entity: "carts" }, reason: "case" })
    expect(await erasure.run("t1", asked.id)).toMatchObject({ state: "blocked", progress: { detail: `hold ${hold.id}`, step: 0, entities: {} } })
    await t.management.releaseHold(caller, { id: hold.id, reason: "r" })
    const done = await erasure.run("t1", asked.id)
    expect(done.state).toBe("completed")
    expect(Object.keys(done.progress.entities as object)).toEqual(["orders", "carts"])
    expect(done.updatedAt).toBeInstanceOf(Date)
  })

  it("completes without keys when no field needs one, and fails when any entity does", async () => {
    const t = setup({})
    const asked = await request(t)
    expect(await make(t).run("t1", asked.id)).toMatchObject({ state: "completed", progress: { keyDestroyed: false, frameworkScrubbed: false } })
    const other = await request(t)
    expect(await make(t, { entities: [{ entity: noteOnly("delete") }, { entity: orders }] }).run("t1", other.id)).toMatchObject({ state: "failed", progress: { detail: "ValidationError" } })
  })

  it("is blocked by a hold placed before the last scrub", async () => {
    const t = setup({})
    const asked = await request(t)
    const scrubbed: unknown[] = []
    const erasure = make(t, { entities: [{ entity: orders }], holds: late(t, { kind: "subject", subjectType: "customer", subjectId: "c1" }), scrubber: { scrub: async (r) => { scrubbed.push(r); return {} } } })
    await erasure.step("t1", asked.id)
    expect(await erasure.step("t1", asked.id)).toMatchObject({ state: "blocked", progress: { detail: "a hold covers the subject" } })
    expect(scrubbed).toEqual([])
  })

  it.each([1, 2, 3])("is blocked by a hold that shield call %i is the first to see", async (from) => {
    const t = setup({ carts: [cart("k1"), cart("k2")] })
    const asked = await request(t)
    const erasure = make(t, { entities: [{ entity: carts }], holds: late(t, { kind: "resource", entity: "carts", id: "k2" }, from), scrubber: { scrub: async () => ({}) } })
    // The delete guard reads `active`, so only the shield calls of the two scrubs see this hold.
    const done = await erasure.step("t1", asked.id)
    expect(done).toMatchObject(from <= 2 ? { state: "blocked", progress: { detail: "a hold covers a row" } } : { state: "running" })
    expect(t.data.carts).toHaveLength(from === 1 ? 2 : 0)
  })

  it("is blocked when the delete guard refuses a row", async () => {
    const t = setup({ carts: [cart("k1")] })
    const asked = await request(t)
    let reads = 0
    const holds = { ...t.holds, active: async () => (++reads > 1 ? [heldBy({ kind: "resource", entity: "carts", id: "k1" })] : []) }
    expect(await make(t, { entities: [{ entity: carts }], holds }).step("t1", asked.id)).toMatchObject({ state: "blocked", progress: { detail: "a hold covers a row" } })
    expect(t.data.carts).toHaveLength(1)
  })

  it("counts rows of an entity with no declared action as unchanged, and scrubs nothing for them", async () => {
    const t = setup({ carts: [cart("k1"), cart("k2")] })
    const asked = await request(t)
    const scrubbed: unknown[] = []
    const retired: unknown[] = []
    const erasure = make(t, { entities: [{ entity: { ...carts, governance: { subject } } }, { entity: orders }], scrubber: { scrub: async (r) => { scrubbed.push(r); return {} } }, invalidate: async (...args) => { retired.push(args) } })
    expect((await erasure.step("t1", asked.id)).progress).toMatchObject({ step: 1, entities: { carts: { unchanged: 2, deleted: 0, anonymized: 0 } } })
    await erasure.step("t1", asked.id)
    expect([scrubbed, retired]).toEqual([[], []])
    expect(t.data.carts).toHaveLength(2)
  })

  it("takes no more steps than asked, refuses other requests, and names a thrown non-error", async () => {
    const t = setup({ carts: carts60(ERASURE_BATCH * 3) })
    const asked = await request(t)
    expect((await make(t).run("t1", asked.id, 2)).revision).toBe(asked.revision + 2)
    const exported = await t.management.requestExport(caller, { ...input, full: true })
    await expect(make(t).step("t1", exported.id)).rejects.toThrow("Erasure request not found")
    await expect(make(t).step("t1", "none")).rejects.toThrow("Erasure request not found")
    const broken = make(t, { scrubber: { scrub: async () => { throw "text" } } })
    expect(await broken.step("t1", asked.id)).toMatchObject({ state: "failed", progress: { detail: "Error" } })
  })

  it("says what to do when exports cannot be removed or one moved", async () => {
    const t = setup({})
    await t.management.requestExport(caller, { ...input, full: true })
    const asked = await request(t)
    const messages: string[] = []
    const erasure = make(t, { entities: [], requests: { ...t.requests, update: async (next) => { if (next.kind === "export") return false; messages.push(String(next.progress.detail)); return t.requests.update(next) } }, objects: { delete: async () => false } as never })
    await erasure.step("t1", asked.id)
    expect(messages).toEqual(["undefined"])
    await expect(make(t, { entities: [] }).step("t1", asked.id)).resolves.toMatchObject({ progress: { detail: "ValidationError" } })
  })
})
