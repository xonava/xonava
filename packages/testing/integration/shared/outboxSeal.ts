import { expect, it } from "vitest"
import { encodeExecutionScopeId, type DurableAuthorityProvenanceV1 } from "@xonava/core/domain"
import { createEnvelopeFromOutboxRecord, deliverOutboxMessage, type DurableOutboxRecord, type EventEnvelope, type OutboxDeliveryRecord, type OutboxAdminPort, type OutboxDeliveryAdoption, type OutboxSealVerifier, type OutboxStore } from "@xonava/core/events"
import type { FrameworkDataScrubber } from "@xonava/core/governance"
import { auditKeyring } from "./auditChain.js"

/** What a dialect provides to the sealed outbox scenarios (docs/spec/audit-chain.md, "Outbox rows"). */
export interface OutboxSealDriver {
  readonly label: string
  /** Appends through the real outbox sink, sealed unless `sealed` is false; several records in one transaction or batch. */
  append(records: readonly DurableOutboxRecord[], sealed?: boolean): Promise<void>
  /** As `append`, then fails: nothing may remain. */
  appendThenFail(records: readonly DurableOutboxRecord[]): Promise<void>
  readonly store: OutboxStore & OutboxDeliveryAdoption & Pick<OutboxAdminPort, "requeue">
  sealing(required?: boolean): { readonly verifier: OutboxSealVerifier; activate(options?: { delivery?: OutboxDeliveryAdoption; pageSize?: number }): Promise<{ rows: number; deliveries: number }> }
  /** The record a relay rebuilds from the stored row `id`, seal included. */
  read(id: string): Promise<DurableOutboxRecord>
  scrubber(): FrameworkDataScrubber
  /** `{outbox}` is the outbox table; `?` marks parameters. */
  exec(statement: string, params?: unknown[]): Promise<void>
  query(statement: string, params?: unknown[]): Promise<Record<string, unknown>[]>
  editDelivery(messageId: string, edit: (record: Record<string, unknown>) => Record<string, unknown>): Promise<void>
  reset(): Promise<void>
}

export const outboxKeyring = auditKeyring({ k1: "audit-key-one-0000000000000000000000" }, "k1")

const scope = { kind: "tenant", tenantId: "acme" } as const
export const outboxScopeId = encodeExecutionScopeId(scope)
const actor = { id: "wf-1", kind: "human", authentication: { kind: "authenticated", method: "session", authenticatedAt: "2026-09-10T00:00:00.000Z" } }
const provenance = { format: "framework.authority-provenance", formatVersion: 1, actor, subject: actor, source: { kind: "route", routeKey: "seal" }, target: { scope, scopeId: outboxScopeId }, grantId: "g", purpose: "p", reason: "r", delegationChain: [], policy: { policyKey: "p", policyVersion: 1, policyDigest: "d", evaluatedAt: "2026-09-10T00:00:00.000Z", authorizationModel: "snapshot" }, issuedAt: "2026-09-10T00:00:00.000Z", correlationId: "cor-1" } as unknown as DurableAuthorityProvenanceV1

export function sealRecord(id: string, payload: unknown = { name: `name-${id}` }): DurableOutboxRecord {
  return { id, type: "item.updated", version: 1, scope, scopeId: outboxScopeId, tenantId: "acme", correlationId: "cor-1", producer: { service: "svc" }, provenance, aggregateType: "item", aggregateId: id, payload, idempotencyKey: `key-${id}`, occurredAt: new Date("2026-09-10T00:00:00.000Z") } as DurableOutboxRecord
}

export function defineOutboxSealScenarios(driver: OutboxSealDriver): void {
  const label = driver.label
  const published: EventEnvelope[] = []
  const relay = async (id: string, patch: Partial<EventEnvelope> = {}) => {
    const envelope = { ...createEnvelopeFromOutboxRecord(await driver.read(id)), ...patch }
    await driver.store.append({ envelope, scopeId: outboxScopeId, idempotencyKey: `key-${id}`, state: "pending", attempt: 0, claim: null } as OutboxDeliveryRecord)
  }
  const deliver = async (id: string, verifier = driver.sealing().verifier) => {
    const result = await deliverOutboxMessage({ store: driver.store, publisher: { publish: async (envelope) => { published.push(envelope) } }, key: { messageId: id, scopeId: outboxScopeId }, owner: "relay", leaseMs: 30_000, seals: verifier })
    return result.record?.lastFailure && result.outcome !== "published" ? `${result.outcome}:${result.record.lastFailure.code}` : result.outcome
  }
  const run = async (id: string, verifier?: OutboxSealVerifier) => { await relay(id); return deliver(id, verifier) }
  const fresh = async (...ids: string[]) => { await driver.reset(); published.length = 0; await driver.append(ids.map((id) => sealRecord(id))) }
  const column = async (id: string, name: string) => (await driver.query(`SELECT ${name} AS value FROM {outbox} WHERE id = ?`, [id]))[0]!.value

  it(`seals each row and publishes it without the seal (${label})`, async () => {
    await fresh("m1", "m2")
    expect(await column("m1", "seal")).toMatch(/^s1:[0-9a-f]{64}$/)
    expect(await column("m2", "seal_kid")).toBe("k1")
    expect([await run("m1"), await run("m2")]).toEqual(["published", "published"])
    expect(published.map((envelope) => ["seal" in envelope, envelope.payload])).toEqual([[false, { name: "name-m1" }], [false, { name: "name-m2" }]])
  })

  it.each([
    ["an edited payload", "UPDATE {outbox} SET payload = ? WHERE id = 'm1'", [JSON.stringify({ name: "forged" })]],
    ["an edited event type", "UPDATE {outbox} SET event_type = ? WHERE id = 'm1'", ["item.deleted"]],
    ["an edited version", "UPDATE {outbox} SET event_version = ? WHERE id = 'm1'", [2]],
    ["a forged seal", "UPDATE {outbox} SET seal = ? WHERE id = 'm1'", [`s1:${"0".repeat(64)}`]],
  ])(`dead-letters a row with %s and never publishes it (${label})`, async (_name, statement, params) => {
    await fresh("m1")
    await driver.exec(statement, params)
    expect(await run("m1")).toBe("dead_lettered:OUTBOX_SEAL_INVALID")
    expect(published).toEqual([])
    // A requeue verifies again.
    await driver.store.requeue({ messageId: "m1", scopeId: outboxScopeId })
    expect(await deliver("m1")).toBe("dead_lettered:OUTBOX_SEAL_INVALID")
  })

  it(`refuses a seal copied from another row, and a row moved to another tenant (${label})`, async () => {
    await fresh("m1", "m2")
    await driver.exec("UPDATE {outbox} SET seal = ? WHERE id = 'm2'", [await column("m1", "seal")])
    expect(await run("m2")).toBe("dead_lettered:OUTBOX_SEAL_INVALID")
    const moved = { kind: "tenant", tenantId: "other" } as const
    const envelope = createEnvelopeFromOutboxRecord(await driver.read("m1"))
    expect(await driver.sealing().verifier.check({ ...envelope, scope: moved, scopeId: encodeExecutionScopeId(moved) }, { messageId: "m1", scopeId: encodeExecutionScopeId(moved) })).toBe("OUTBOX_SEAL_INVALID")
    expect(published).toEqual([])
  })

  it(`verifies the delivery record itself: an edit, a swap or a stripped seal after the relay is caught (${label})`, async () => {
    await fresh("m1", "m2", "m3")
    await driver.sealing().activate()
    for (const id of ["m1", "m2", "m3"]) await relay(id)
    const envelopeOf = (record: Record<string, unknown>) => record.envelope as Record<string, unknown>
    await driver.editDelivery("m1", (record) => ({ ...record, envelope: { ...envelopeOf(record), payload: { name: "forged" } } }))
    await driver.editDelivery("m2", (record) => { const { seal: _seal, ...envelope } = envelopeOf(record); return { ...record, envelope } })
    await driver.editDelivery("m3", (record) => ({ ...record, envelope: { ...envelopeOf(record), causationId: "other" } }))
    expect([await deliver("m1"), await deliver("m2"), await deliver("m3")]).toEqual(["dead_lettered:OUTBOX_SEAL_INVALID", "dead_lettered:OUTBOX_SEAL_MISSING", "dead_lettered:OUTBOX_SEAL_INVALID"])
    expect(published).toEqual([])
  })

  it(`does not publish a delivered message again when its old row is relayed again (${label})`, async () => {
    await fresh("m1")
    await run("m1")
    await relay("m1")
    expect(await deliver("m1")).toBe("not_claimable")
    expect(published).toHaveLength(1)
  })

  it(`keeps unsealed rows publishable until activation, adopts what exists, and then requires a seal (${label})`, async () => {
    await driver.reset(); published.length = 0
    await driver.append([sealRecord("old"), sealRecord("waiting"), sealRecord("early")], false)
    expect(await column("old", "seal")).toBeNull()
    expect(await run("early")).toBe("published")
    await relay("waiting")
    expect(await driver.sealing(true).verifier.check(createEnvelopeFromOutboxRecord(await driver.read("old")), { messageId: "old", scopeId: outboxScopeId })).toBe("OUTBOX_SEAL_MISSING")
    const activated = await driver.sealing().activate({ delivery: driver.store, pageSize: 1 })
    expect(activated).toMatchObject({ rows: 3, deliveries: 1 })
    await expect(driver.sealing().activate()).rejects.toThrow(/already activated/)
    expect(await deliver("waiting")).toBe("published")
    expect(await run("old")).toBe("published")
    await driver.append([sealRecord("late")], false)
    expect(await run("late")).toBe("dead_lettered:OUTBOX_SEAL_MISSING")
  })

  it(`leaves nothing behind when the transaction or batch fails (${label})`, async () => {
    await driver.reset()
    await expect(driver.appendThenFail([sealRecord("m1")])).rejects.toThrow()
    expect(await driver.query("SELECT id FROM {outbox}")).toEqual([])
  })

  it(`an erased row stays publishable in its emptied form, and a tampered one stays refused (${label})`, async () => {
    await fresh("m1", "m2", "m3")
    await driver.exec("UPDATE {outbox} SET payload = ? WHERE id = 'm2'", [JSON.stringify({ name: "forged" })])
    const erasure = { tenantId: "acme", resources: ["m1", "m2"].map((id) => ({ type: "item", id })), terms: [] } as never
    await driver.scrubber().scrub(erasure)
    expect(await column("m1", "seal")).toMatch(/^e1:/)
    expect(await column("m2", "seal")).toMatch(/^s1:/)
    expect([await run("m1"), await run("m2"), await run("m3")]).toEqual(["published", "dead_lettered:OUTBOX_SEAL_INVALID", "published"])
    expect(published.map((envelope) => envelope.payload)).toEqual([{}, { name: "name-m3" }])
  })

  it(`seals concurrent appends, each row verifiable (${label})`, async () => {
    await driver.reset(); published.length = 0
    const ids = Array.from({ length: 16 }, (_, index) => `c${index}`)
    await Promise.all(ids.map((id) => driver.append([sealRecord(id)])))
    const outcomes: string[] = []
    for (const id of ids) outcomes.push(await run(id))
    expect(outcomes).toEqual(ids.map(() => "published"))
  })
}
