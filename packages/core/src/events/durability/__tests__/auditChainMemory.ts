import { createAuditKeyring, createAuditSealer, auditChainScope, type AuditActivationStore, type AuditSeal, type AuditChainLink, type AuditChainPruneStore, type AuditChainReader, type AuditChainRow, type AuditChainWriter, type AuditKeyring, type AuditPruneMarker, type AuditRecord } from "../../index"
import type { SecretProvider, SecretValue } from "../../../secrets/secrets"
import { secretReference } from "../../../secrets/secrets"

export const KEY_ONE = "audit-key-one-0000000000000000000000"
export const KEY_TWO = "audit-key-two-0000000000000000000000"

export function memoryProvider(values: Record<string, string | Uint8Array>): SecretProvider & { values: Record<string, string | Uint8Array> } {
  return { values, async resolve(reference): Promise<SecretValue> { const value = values[reference.key]; if (value === undefined) throw new Error(`no secret ${reference.key}`); return { value } } }
}

export function keyringOf(values: Record<string, string>, active: string, options?: { cacheMs?: number; now?: () => number }): AuditKeyring {
  const provider = memoryProvider(values)
  return createAuditKeyring(provider, { activeKeyId: active, keys: Object.fromEntries(Object.keys(values).map((id) => [id, secretReference("mem", id)])) }, options)
}

export function record(index: number, tenantId: string | null = null): AuditRecord {
  return { id: `rec-${String(index).padStart(4, "0")}`, occurredAt: new Date(1_700_000_000_000 + index * 1000), action: "update", resourceType: "item", resourceId: `item-${index}`, actor: { id: `user-${index}`, kind: "human", authentication: { kind: "anonymous" } } as AuditRecord["actor"], tenantId, oldValue: { name: `old-${index}` }, newValue: { name: `new-${index}` }, metadata: { n: index } }
}

/** An in-memory audit table with the same reader, writer and prune ports the SQL stores implement. Rows are public so a test can tamper with them. */
export class MemoryAuditTable implements AuditChainReader, AuditChainWriter, AuditChainPruneStore, AuditActivationStore {
  rows: AuditChainRow[] = []
  activationRow: AuditPruneMarker | undefined
  markerRows: AuditPruneMarker[] = []
  constructor(private readonly clock: () => number = () => 1_800_000_000_000) {}
  async insert(keyring: AuditKeyring, rec: AuditRecord): Promise<void> {
    const sealed = await createAuditSealer(keyring).seal(rec)
    this.rows.push({ id: rec.id, createdAtMs: rec.occurredAt.getTime(), tenantId: rec.tenantId, action: rec.action, resourceType: rec.resourceType, resourceId: rec.resourceId, actorId: rec.actor.id, actorType: rec.actor.kind, oldValue: rec.oldValue, newValue: rec.newValue, metadata: rec.metadata ?? null, seal: sealed.seal, sealKid: sealed.sealKid, fieldDigests: sealed.fieldDigests, erased: null, chainScope: sealed.chainScope, chainSeq: null, chainPrev: null, chainMac: null, chainKid: null })
  }
  insertLegacy(id: string): void {
    this.rows.push({ id, createdAtMs: 1, tenantId: null, action: "update", resourceType: "item", resourceId: "x", actorId: "a", actorType: "human", oldValue: null, newValue: null, metadata: null, seal: null, sealKid: null, fieldDigests: null, erased: null, chainScope: null, chainSeq: null, chainPrev: null, chainMac: null, chainKid: null })
  }
  edit(id: string, patch: Partial<{ -readonly [K in keyof AuditChainRow]: AuditChainRow[K] }>): void { this.rows = this.rows.map((row) => (row.id === id ? { ...row, ...patch } : row)) }
  at(seq: number, scope = "g"): AuditChainRow { return this.rows.find((row) => row.chainScope === scope && row.chainSeq === seq)! }
  private linkedOf(scope: string) { return this.rows.filter((row) => row.chainScope === scope && row.chainSeq !== null).sort((a, b) => a.chainSeq! - b.chainSeq!) }
  async scopes() { return [...new Set([...this.rows.filter((row) => row.chainSeq !== null).map((row) => row.chainScope!), ...this.markerRows.map((marker) => marker.scope)])] }
  async linked(scope: string, afterSeq: number, limit: number) { return this.linkedOf(scope).filter((row) => row.chainSeq! > afterSeq).slice(0, limit) }
  async pending(afterId: string | null, limit: number) { return this.rows.filter((row) => row.seal !== null && row.chainSeq === null && (afterId === null || row.id > afterId)).sort((a, b) => (a.id < b.id ? -1 : 1)).slice(0, limit) }
  async markers(scope: string) { return this.markerRows.filter((marker) => marker.scope === scope) }
  async activation() { return this.activationRow }
  async unsealed(afterId: string | null, limit: number) { return this.rows.filter((row) => row.seal === null && row.chainSeq === null && (afterId === null || row.id > afterId)).sort((a, b) => (a.id < b.id ? -1 : 1)).slice(0, limit) }
  async adopt(seals: readonly { id: string; seal: AuditSeal }[]) {
    let written = 0
    for (const { id, seal } of seals) {
      const row = this.rows.find((candidate) => candidate.id === id)
      if (row && row.seal === null && row.chainSeq === null) { this.edit(id, { seal: seal.seal, sealKid: seal.sealKid, fieldDigests: seal.fieldDigests, chainScope: seal.chainScope }); written += 1 }
    }
    return written
  }
  async writeActivation(marker: AuditPruneMarker) { this.activationRow ??= marker }
  async unprotected() { const rows = this.rows.filter((row) => row.seal === null && row.chainSeq === null); return { count: rows.length, newestAtMs: null } }
  async pendingScopes() { return [...new Set(this.rows.filter((row) => row.seal !== null && row.chainSeq === null).map((row) => row.chainScope!))] }
  async head(scope: string) {
    const row = this.linkedOf(scope).at(-1)
    const marker = [...this.markerRows.filter((m) => m.scope === scope)].sort((a, b) => a.throughSeq - b.throughSeq).at(-1)
    if (row && (!marker || row.chainSeq! >= marker.throughSeq)) return { seq: row.chainSeq!, mac: row.chainMac!, row }
    return marker ? { seq: marker.throughSeq, mac: marker.throughMac, marker } : undefined
  }
  async pendingOf(scope: string, limit: number) { return this.rows.filter((row) => row.chainScope === scope && row.seal !== null && row.chainSeq === null).sort((a, b) => a.createdAtMs - b.createdAtMs || (a.id < b.id ? -1 : 1)).slice(0, limit) }
  async append(scope: string, links: readonly AuditChainLink[]): Promise<"ok" | "conflict"> {
    if (links.some((link) => this.linkedOf(scope).some((row) => row.chainSeq === link.seq && row.id !== link.id))) return "conflict"
    for (const link of links) if (this.rows.find((row) => row.id === link.id)!.chainSeq === null) this.edit(link.id, { chainSeq: link.seq, chainPrev: link.prev, chainMac: link.mac, chainKid: link.kid })
    return "ok"
  }
  async deleteUnprotectedExpired(olderThanMs: number, limit: number) {
    const doomed = this.rows.filter((row) => row.seal === null && row.chainSeq === null && row.createdAtMs < this.clock() - olderThanMs).slice(0, limit)
    this.rows = this.rows.filter((row) => !doomed.includes(row))
    return doomed.length
  }
  async leading(scope: string, olderThanMs: number, limit: number) { return this.linkedOf(scope).slice(0, limit).map((row) => ({ seq: row.chainSeq!, mac: row.chainMac!, expired: row.createdAtMs < this.clock() - olderThanMs })) }
  async deleteThrough(scope: string, throughSeq: number, marker: AuditPruneMarker) {
    const before = this.rows.length
    this.rows = this.rows.filter((row) => !(row.chainScope === scope && row.chainSeq !== null && row.chainSeq <= throughSeq))
    this.markerRows.push(marker)
    return before - this.rows.length
  }
}

export { auditChainScope }
