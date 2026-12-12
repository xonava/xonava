import { vi, type Mock } from "vitest"
import { z } from "zod"
import { bindAbacSecurityDigest, evaluatePredicate, type NormalizedAbacPolicy, type PredicateNode } from "@xonava/core/domain"
import { defineEntity } from "@xonava/core/entity"
import { withDurableCodecs, type PersistenceProvider } from "@xonava/core/persistence"
import { codecRegistry } from "../../../../core/src/persistence/__tests__/durableCodecFixtures"
import { CRUD } from "../crud"
import { allowAllAbacBundle, allowAllModuleFacts, canonicalRequestNormalization, trustedSession } from "./canonicalRequest"
import { grantingIdempotencyPort } from "./testIdempotency"

type Stored = Record<string, unknown>

export const PRICE_SMALL = "00000000000000000100"
export const PRICE_LARGE = "00000000000000009900"

/** The wire (encoded) form of a ledger row, as every HTTP body and response carries it. */
export const wire = (overrides: Record<string, unknown> = {}) => ({ label: "lunch", price: PRICE_SMALL, paidAt: "2024-01-02T03:04:05.000Z", tags: "a,b", cost: "EUR:5", ...overrides })

const conditions = { version: 2 as const, systemScope: { logic: "AND" as const, conditions: [] }, userFilters: { logic: "AND" as const, conditions: [] } }

/** A read policy whose row predicate is `rows`, as the bundle of one module. */
export async function readPolicyBundle(moduleKey: string, rows: PredicateNode) {
  const policies: NormalizedAbacPolicy[] = [{
    source: { policyId: `${moduleKey}-read`, scopeType: "tenant_default" }, moduleKey, effect: "allow", priority: 1,
    payload: { actions: ["read"], capabilities: [], conditions }, compiledConditions: rows,
  }]
  return bindAbacSecurityDigest({ mode: "tenant", moduleKey, policies, context: {}, defaultEffect: "deny", fieldCatalog: {} })
}

export function ledgerDefinition(extra: Record<string, unknown> = {}) {
  return defineEntity<Stored, any, any, any, any>({
    moduleKey: "ledger.entries",
    entity: {
      name: "ledger", primaryKey: "id", tenantField: "tenantId", versionField: "version",
      fields: {
        id: { type: "string" }, tenantId: { type: "string" }, version: { type: "number" }, label: { type: "string" },
        price: { type: "custom", durableCodec: "cents", nullable: true }, paidAt: { type: "custom", durableCodec: "instant" },
        tags: { type: "custom", durableCodec: "tags" }, cost: { type: "custom", durableCodec: "money" },
      },
    },
    durableCodecs: codecRegistry,
    entityScope: { kind: "tenant" }, policy: { skipCapabilityCheck: true }, cache: false,
    audit: { resource: "ledger", includeValues: true },
    validation: {
      createBody: z.strictObject({ label: z.string(), price: z.string().nullable().optional(), paidAt: z.string(), tags: z.string(), cost: z.string() }),
      updateBody: z.strictObject({ label: z.string(), price: z.string().nullable(), paidAt: z.string(), tags: z.string(), cost: z.string() }).partial(),
      idParams: z.object({ id: z.string() }),
    },
    filterableColumns: ["label", "price", "paidAt", "cost"], sortableColumns: ["price", "paidAt", "label"],
    listDefaults: { sortColumn: "price" },
    ...extra,
  } as never)
}

/** Persistence that keeps the STORED form of each row, behind the domain view an adapter applies: the stored rows are what a database would hold. */
export function ledgerHarness(options: { durableCodecs?: boolean; bundle?: (moduleKey: string) => Promise<unknown>; definition?: ReturnType<typeof ledgerDefinition> } = {}) {
  const stored = new Map<string, Stored>()
  const audit: Array<Record<string, any>> = []
  const definition = options.definition ?? ledgerDefinition()
  const select = (filter?: PredicateNode) => [...stored.values()].filter((row) => !filter || evaluatePredicate(row, filter))
  const writes: Mock = vi.fn()
  const storage = {
    findById: async (id: string) => (stored.has(id) ? { ...stored.get(id)! } : null),
    findOneWhere: async (filter: PredicateNode) => { const row = select(filter)[0]; return row ? { ...row } : null },
    countUpTo: async (filter: PredicateNode | undefined, limit: number) => Math.min(select(filter).length, limit),
    findMany: async (query?: { filter?: PredicateNode; sort?: Array<{ field: string; direction: string }> }) => {
      const rows = select(query?.filter).map((row) => ({ ...row }))
      const field = query?.sort?.[0]?.field ?? "id"
      const direction = query?.sort?.[0]?.direction === "desc" ? -1 : 1
      rows.sort((a, b) => (String(a[field]) < String(b[field]) ? -1 : String(a[field]) > String(b[field]) ? 1 : 0) * direction)
      return { rows, rowCount: rows.length, page: 1, pageSize: 20 }
    },
    insert: async (data: Stored) => { writes("insert", data); stored.set(String(data.id), { ...data }); return { ...data } },
    update: async (id: string, patch: Stored) => { writes("update", patch); const current = stored.get(id)!; const next = { ...current, ...patch, version: Number(current.version) + 1 }; stored.set(id, next); return { ...next } },
    updateOneWhereReturning: async (filter: PredicateNode, patch: Stored) => {
      const current = select(filter)[0]
      if (!current) return null
      writes("updateOneWhereReturning", patch)
      const next = { ...current, ...patch, version: Number(current.version) + 1 }
      stored.set(String(current.id), next)
      return { ...next }
    },
    delete: async (id: string) => { stored.delete(id) },
    deleteWhere: async (filter: PredicateNode) => { const rows = select(filter); rows.forEach((row) => stored.delete(String(row.id))); return { deletedCount: rows.length } },
  }
  const persistence = {
    dialect: "memory",
    capabilities: { interactiveTransactions: true, atomicBatch: false, ...(options.durableCodecs === false ? {} : { durableCodecs: true }), returningInsert: true, readSessions: false, jsonQueries: false, exactDecimal: false, persistentConnection: false, maxPageSize: 100 },
    repository: () => withDurableCodecs(storage, definition.entity as never, "domain"),
    runInTransaction: async (work: (provider: PersistenceProvider) => Promise<unknown>) => work(persistence),
  } as unknown as PersistenceProvider
  const handlers = CRUD(definition as never, {
    adapterDeps: {
      assertValidCsrf: () => undefined, createIdempotencyPort: grantingIdempotencyPort, resolveModuleAuthorizationFacts: allowAllModuleFacts,
      resolveAbacBundle: ({ moduleKey }: { moduleKey: string }) => (options.bundle ?? allowAllAbacBundle)(moduleKey),
    } as never,
    requestNormalization: canonicalRequestNormalization(trustedSession({ kind: "tenant", tenantId: "tenant-1" }), "ledger.entries"),
    scope: { scope: "tenant" },
    createPersistence: () => persistence,
    getCacheAdapter: vi.fn(),
    runtimeCapabilities: { deferredExecution: true, cache: false },
    auditSinkFactory: () => ({ write: (record: Record<string, any>) => { audit.push(record); return Promise.resolve() } }) as never,
  } as never)
  return { handlers, stored, audit, writes, definition, storage }
}
