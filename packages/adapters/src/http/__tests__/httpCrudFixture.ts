import { vi } from "vitest"
import { z } from "zod"
import { defineEntity, type EntityValidationSchemaInputs } from "@xonava/core/entity"
import { evaluatePredicate, type PredicateNode } from "@xonava/core/domain"
import type { CacheAdapter } from "@xonava/core/cache"
import type { EntityCacheConfig } from "@xonava/core/entity"
import type { PersistenceProvider } from "@xonava/core/persistence"
import type { FrameworkRequestNormalization } from "../../server"
import { CRUD } from "../crud"
import { allowAllAbacBundle, allowAllModuleFacts, canonicalRequestNormalization, trustedSession } from "./canonicalRequest"
import { KEY_HEADER, grantingIdempotencyPort } from "./testIdempotency"

type Row = { id: string; tenantId: string; name: string; version: number }

export function httpCrudFixture(options: { cache?: { adapter: CacheAdapter; choice: Partial<EntityCacheConfig> }; deny?: boolean; disabled?: boolean; protectedFields?: readonly string[]; requestNormalization?: FrameworkRequestNormalization; validation?: EntityValidationSchemaInputs<unknown, { name: string }, { name: string }> } = {}) {
  const rows = new Map<string, Row>()
  const select = (filter?: PredicateNode) => [...rows.values()].filter(row => !filter || evaluatePredicate(row, filter))
  const repository = {
    findById: vi.fn(async (id: string) => rows.get(id) ?? null),
    findOneWhere: vi.fn(async (filter: PredicateNode) => select(filter)[0] ?? null),
    findMany: vi.fn(async ({ filter }: { filter?: PredicateNode }) => ({ rows: select(filter), rowCount: select(filter).length, page: 1, pageSize: 20 })),
    countUpTo: vi.fn(async (filter: PredicateNode | undefined, limit: number) => Math.min(select(filter).length, limit)),
    insert: vi.fn(async (data: Row) => { rows.set(data.id, { ...data }); return { ...data } }),
    update: vi.fn(async (id: string, patch: Partial<Row>) => { const current = rows.get(id); if (!current) throw new Error("missing row"); const updated = { ...current, ...patch, version: current.version + 1 }; rows.set(id, updated); return { ...updated } }),
    delete: vi.fn(async (id: string) => { rows.delete(id) }),
    updateOneWhereReturning: vi.fn(async (filter: PredicateNode, patch: Partial<Row>) => {
      const current = select(filter)[0]
      if (!current) return null
      const updated = { ...current, ...patch, version: current.version + 1 }
      rows.set(updated.id, updated)
      return { ...updated }
    }),
    deleteWhere: vi.fn(async (filter: PredicateNode) => {
      const matches = select(filter)
      for (const row of matches) rows.delete(row.id)
      return { deletedCount: matches.length }
    }),
  }
  const persistence = {
    dialect: 'test',
    capabilities: { interactiveTransactions: true, atomicBatch: false, returningInsert: true, readSessions: false, jsonQueries: false, exactDecimal: false, persistentConnection: false, maxPageSize: 100 },
    repository: () => repository,
    runInTransaction: async (work: (provider: PersistenceProvider) => Promise<unknown>) => work(persistence),
  } as PersistenceProvider
  const entity = defineEntity<Row, { name: string }, { name: string }>({
    moduleKey: 'http.people',
    entity: { name: 'person', primaryKey: 'id', tenantField: 'tenantId', versionField: 'version', fields: { id: { type: 'string' }, tenantId: { type: 'string' }, name: { type: 'string' }, version: { type: 'number' } } },
    entityScope: { kind: 'tenant' }, policy: { skipCapabilityCheck: true },
    cache: options.cache?.choice ?? false, audit: false,
    validation: options.validation ?? { createBody: z.object({ name: z.string() }), updateBody: z.object({ name: z.string() }), idParams: z.object({ id: z.string() }) },
    ...(options.disabled ? { routes: { list: false, detail: false, create: false, update: false, delete: false } } : {}),
  })
  const handlers = CRUD(entity, {
    adapterDeps: { assertValidCsrf: () => undefined, createIdempotencyPort: grantingIdempotencyPort, resolveModuleAuthorizationFacts: allowAllModuleFacts, resolveAbacBundle: async ({ moduleKey }) => options.deny ? null : allowAllAbacBundle(moduleKey, options.cache ? "all" : undefined) },
    requestNormalization: options.requestNormalization ?? canonicalRequestNormalization(trustedSession({ kind: 'tenant', tenantId: 'tenant-1' }), 'http.people'),
    scope: { scope: 'tenant' },
    createPersistence: () => persistence,
    getCacheAdapter: options.cache ? async () => options.cache!.adapter : vi.fn(),
    ...(options.cache ? { runtimeCapabilities: { deferredExecution: false, cache: true } } : {}),
    ...(options.protectedFields ? { update: { protectedFields: options.protectedFields } } : {}),
  })
  return { handlers, repository, rows }
}
