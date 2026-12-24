// The same stores @xonava/testing ships, over core sources.
import { Predicate } from "../../domain"
import {
  GOVERNANCE_REQUEST_ENTITY, governanceRequestFromRow, governanceRequestRow, LEGAL_HOLD_ENTITY, legalHoldFromRow, legalHoldRow,
  type GovernanceRequest, type GovernanceRequestStore, type LegalHold, type LegalHoldStore, type SubjectKeyRecord, type SubjectKeyStore,
} from ".."
import type { SemanticAtomicBatchProvider } from "../../persistence/atomicBatchCommands"
import { createMemory } from "../../approval/__tests__/memory"

type Row = Record<string, unknown>
type Rows = { findById(id: string): Promise<Row | null>; findMany(query: object): Promise<{ rows: Row[] }>; insert(row: Row): Promise<unknown>; update(id: string, patch: Row): Promise<unknown> }
const fresh = () => createMemory().persistence as SemanticAtomicBatchProvider
const rows = (provider: SemanticAtomicBatchProvider, entity: unknown) => provider.repository(entity as never) as unknown as Rows

/**
 * In-memory legal holds over `provider`, the one governance management writes to. A placement waits for the shields already
 * running, as the database stores do.
 */
export function createInMemoryLegalHoldStore(provider: SemanticAtomicBatchProvider = fresh()): LegalHoldStore {
  const shields = new Set<Promise<unknown>>()
  const batch = provider.executeSemanticAtomicBatch.bind(provider)
  provider.executeSemanticAtomicBatch = async (commands, ...rest) => {
    if (commands.some((command) => command.kind === "insert" && command.entity.name === LEGAL_HOLD_ENTITY.name)) await Promise.allSettled([...shields])
    return batch(commands, ...rest)
  }
  const table = () => rows(provider, LEGAL_HOLD_ENTITY)
  const active = async (tenantId: string) =>
    (await table().findMany({ filter: Predicate.eq("tenantId", tenantId), pagination: { page: 1, pageSize: 100_000 } })).rows
      .map(legalHoldFromRow).filter((hold) => !hold.releasedAt).sort((a, b) => a.id.localeCompare(b.id))
  return Object.freeze({
    async place(hold: LegalHold) {
      await Promise.allSettled([...shields])
      await table().insert({ ...legalHoldRow(hold), releasedAt: null })
    },
    async release(release: Parameters<LegalHoldStore["release"]>[0]) {
      const found = await table().findById(release.id)
      if (!found || found.tenantId !== release.tenantId || found.releasedAt) return undefined
      const values = { releasedAt: release.releasedAt, releasedBy: release.releasedBy, releaseReason: release.releaseReason }
      await table().update(release.id, values)
      return legalHoldFromRow({ ...found, ...values })
    },
    active,
    async shield<T>(tenantId: string, work: (current: readonly LegalHold[]) => Promise<T>) {
      const running = active(tenantId).then(work)
      shields.add(running)
      try { return await running } finally { shields.delete(running) }
    },
  })
}

export function createInMemoryGovernanceRequestStore(provider: SemanticAtomicBatchProvider = fresh()): GovernanceRequestStore {
  const table = () => rows(provider, GOVERNANCE_REQUEST_ENTITY)
  const stored = async (tenantId: string, id: string) => {
    const row = await table().findById(id)
    return row?.tenantId === tenantId ? governanceRequestFromRow(row) : undefined
  }
  return Object.freeze({
    async insert(request: GovernanceRequest) { await table().insert(governanceRequestRow(request)) },
    get: stored,
    async ofSubject(tenantId: string, subjectType: string, subjectId: string) {
      const found = await table().findMany({ filter: Predicate.and(Predicate.eq("tenantId", tenantId), Predicate.eq("subjectType", subjectType), Predicate.eq("subjectId", subjectId)), pagination: { page: 1, pageSize: 100_000 } })
      return found.rows.map(governanceRequestFromRow).sort((a, b) => a.id.localeCompare(b.id))
    },
    async update(next: GovernanceRequest) {
      const found = await stored(next.tenantId, next.id)
      if (found?.revision !== next.revision - 1) return false
      await table().update(next.id, governanceRequestRow(next))
      return true
    },
  })
}

export function createInMemorySubjectKeyStore(): SubjectKeyStore {
  const keys = new Map<string, SubjectKeyRecord>()
  const at = (tenantId: string, subjectType: string, subjectId: string) => JSON.stringify([tenantId, subjectType, subjectId])
  return Object.freeze({
    async get(tenantId: string, subjectType: string, subjectId: string) { return keys.get(at(tenantId, subjectType, subjectId)) },
    async create(record: SubjectKeyRecord) {
      const id = at(record.tenantId, record.subjectType, record.subjectId)
      const stored = keys.get(id) ?? Object.freeze({ ...record })
      keys.set(id, stored)
      return stored
    },
    async destroy(tenantId: string, subjectType: string, subjectId: string) {
      keys.set(at(tenantId, subjectType, subjectId), Object.freeze({ tenantId, subjectType, subjectId, wrappedBy: null, wrapped: null }))
    },
  })
}
