import type { GovernanceRequest, GovernanceRequestStore, LegalHold, LegalHoldStore, SubjectKeyRecord, SubjectKeyStore } from "@xonava/core/governance"

/** In-memory legal holds. A placement waits for the shields already running, as the database stores do. */
export function createInMemoryLegalHoldStore(): LegalHoldStore {
  const holds = new Map<string, LegalHold>()
  const shields = new Set<Promise<unknown>>()
  const active = async (tenantId: string) => [...holds.values()].filter((hold) => hold.tenantId === tenantId && !hold.releasedAt).sort((a, b) => a.id.localeCompare(b.id))
  return Object.freeze({
    async place(hold: LegalHold) {
      await Promise.allSettled([...shields])
      if (holds.has(hold.id)) throw new Error("A legal hold with this id exists")
      holds.set(hold.id, hold)
    },
    async release(release: Parameters<LegalHoldStore["release"]>[0]) {
      const hold = holds.get(release.id)
      if (!hold || hold.tenantId !== release.tenantId || hold.releasedAt) return undefined
      const released = Object.freeze({ ...hold, releasedAt: release.releasedAt, releasedBy: release.releasedBy, releaseReason: release.releaseReason })
      holds.set(hold.id, released)
      return released
    },
    active,
    async shield<T>(tenantId: string, work: (current: readonly LegalHold[]) => Promise<T>) {
      const running = active(tenantId).then(work)
      shields.add(running)
      try { return await running } finally { shields.delete(running) }
    },
  })
}

export function createInMemoryGovernanceRequestStore(): GovernanceRequestStore {
  const requests = new Map<string, GovernanceRequest>()
  return Object.freeze({
    async insert(request: GovernanceRequest) {
      if (requests.has(request.id)) throw new Error("A request with this id exists")
      requests.set(request.id, structuredClone(request))
    },
    async get(tenantId: string, id: string) {
      const found = requests.get(id)
      return found?.tenantId === tenantId ? structuredClone(found) : undefined
    },
    async update(next: GovernanceRequest) {
      const found = requests.get(next.id)
      if (found?.tenantId !== next.tenantId || found.revision !== next.revision - 1) return false
      requests.set(next.id, structuredClone(next))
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
