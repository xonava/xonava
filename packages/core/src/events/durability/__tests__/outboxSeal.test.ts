import { describe, expect, it } from "vitest"
import { encodeExecutionScopeId, type DurableAuthorityProvenanceV1 } from "../../../domain"
import {
  OUTBOX_ACTIVATION_SCOPE, activateOutboxSealing, checkOutboxSeal, createEnvelopeFromOutboxRecord, createOutboxSealer, createOutboxSealVerifier, deliverOutboxMessage,
  type AuditPruneMarker, type DurableOutboxRecord, type EventEnvelope, type OutboxActivationStore, type OutboxDeliveryRecord, type OutboxStore,
} from "../../index"
import { claimOutboxDelivery, markOutboxDeliveryPublished, outboxClaimFence, recordOutboxDeliveryFailure } from "../delivery"
import { KEY_ONE, KEY_TWO, keyringOf } from "./auditChainMemory"

const keyring = keyringOf({ k1: KEY_ONE }, "k1")
const sealer = createOutboxSealer(keyring)
const scope = { kind: "tenant", tenantId: "acme" } as const
const scopeId = encodeExecutionScopeId(scope)
const actor = { id: "wf-1", kind: "human", authentication: { kind: "authenticated", method: "session", authenticatedAt: "2026-09-10T00:00:00.000Z" } }
const provenance = { format: "framework.authority-provenance", formatVersion: 1, actor, subject: actor, source: { kind: "route", routeKey: "seal" }, target: { scope, scopeId }, grantId: "g", purpose: "p", reason: "r", delegationChain: [], policy: { policyKey: "p", policyVersion: 1, policyDigest: "d", evaluatedAt: "2026-09-10T00:00:00.000Z", authorizationModel: "snapshot" }, issuedAt: "2026-09-10T00:00:00.000Z", correlationId: "cor-1" } as unknown as DurableAuthorityProvenanceV1
const record: DurableOutboxRecord = { id: "m1", type: "item.updated", version: 1, scope, scopeId, correlationId: "cor-1", producer: { service: "svc" }, provenance, aggregateType: "item", aggregateId: "i1", payload: { name: "a", at: "2026-09-10T00:00:00.000Z" }, idempotencyKey: "key-1", occurredAt: new Date("2026-09-10T00:00:00.000Z") } as unknown as DurableOutboxRecord
const key = { messageId: "m1", scopeId }
const facts = { messageId: "m1", eventType: "item.updated", payloadVersion: 1, scopeId, occurredAt: "2026-09-10T00:00:00.000Z", provenance, payload: { name: "a", at: "2026-09-10T00:00:00.000Z" } }

const sealedEnvelope = async (): Promise<EventEnvelope> => createEnvelopeFromOutboxRecord({ ...record, seal: await sealer.seal(record) })
const strict = createOutboxSealVerifier({ keyring, required: true })

describe("outbox seal", () => {
  it("covers the values as they are stored, under the active key, and keeps the erased form apart", async () => {
    const seal = await sealer.seal(record)
    expect(seal).toEqual(await sealer.sealFacts(facts))
    expect(await sealer.seal({ ...record, payload: { name: "a", at: new Date("2026-09-10T00:00:00.000Z"), gone: undefined } })).toEqual(seal)
    expect(seal.mac).toMatch(/^s1:[0-9a-f]{64}$/)
    expect(seal.kid).toBe("k1")
    const erased = await sealer.sealFacts(facts, { erased: true })
    expect(erased.mac).toMatch(/^e1:/)
    expect(await checkOutboxSeal(keyring, facts, erased)).toBe("valid")
    expect(await checkOutboxSeal(keyring, facts, { ...erased, mac: erased.mac.replace("e1:", "s1:") })).toBe("invalid")
    for (const mac of ["", "x1:00", seal.mac.slice(3)]) expect(await checkOutboxSeal(keyring, facts, { mac, kid: "k1" })).toBe("invalid")
    expect(await checkOutboxSeal(keyring, facts, { mac: seal.mac, kid: "gone" })).toBe("unknown-key")
  })

  it("a row adopted without a stored provenance covers everything else, also after erasure", async () => {
    for (const [erased, form] of [[false, "a1:"], [true, "b1:"]] as const) {
      const seal = await sealer.sealFacts({ ...facts, provenance: null }, { withoutProvenance: true, erased })
      expect(seal.mac.slice(0, 3)).toBe(form)
      expect(await checkOutboxSeal(keyring, facts, seal)).toBe("valid")
      expect(await checkOutboxSeal(keyring, { ...facts, payload: {} }, seal)).toBe("invalid")
      expect(await checkOutboxSeal(keyring, facts, { ...seal, mac: seal.mac.replace(form, "s1:") })).toBe("invalid")
    }
  })

  it.each(["messageId", "eventType", "payloadVersion", "scopeId", "occurredAt", "provenance", "payload"] as const)("notices a changed %s", async (field) => {
    const seal = await sealer.sealFacts(facts)
    expect(await checkOutboxSeal(keyring, { ...facts, [field]: field === "payloadVersion" ? 2 : "other" }, seal)).toBe("invalid")
  })

  it("survives rotation while the old key is held", async () => {
    const seal = await sealer.seal(record)
    expect(await checkOutboxSeal(keyringOf({ k1: KEY_ONE, k2: KEY_TWO }, "k2"), facts, seal)).toBe("valid")
  })

  it("refuses an envelope whose unsealed fields disagree with the sealed ones", async () => {
    const envelope = await sealedEnvelope()
    expect(await strict.check(envelope, key)).toBeUndefined()
    const platform = { kind: "platform", platformKey: "p" } as const
    for (const [patch, at] of [
      [{ correlationId: "other" }, key], [{ causationId: "other" }, key], [{ scope: platform }, key],
      [{}, { messageId: "m2", scopeId }], [{}, { messageId: "m1", scopeId: encodeExecutionScopeId(platform) }],
      [{ payload: { name: "b" } }, key],
    ] as const) expect(await strict.check({ ...envelope, ...patch }, at)).toBe("OUTBOX_SEAL_INVALID")
  })

  it("accepts an unsealed envelope only until the activation record exists", async () => {
    const envelope = createEnvelopeFromOutboxRecord(record)
    let marker: AuditPruneMarker | undefined
    const verifier = createOutboxSealVerifier({ keyring, activation: async () => marker })
    expect(await verifier.check(envelope, key)).toBeUndefined()
    marker = { scope: OUTBOX_ACTIVATION_SCOPE, throughSeq: 0, throughMac: "outbox", at: 1, kid: "k1", mac: "altered" }
    expect(await verifier.check(envelope, key)).toBe("OUTBOX_SEAL_MISSING")
    marker = undefined
    expect(await verifier.check(envelope, key)).toBe("OUTBOX_SEAL_MISSING")
    expect(await strict.check(envelope, key)).toBe("OUTBOX_SEAL_MISSING")
    expect(() => createOutboxSealVerifier({ keyring })).toThrow(/required: true or an activation reader/)
    expect(() => createOutboxSealVerifier({ keyring, required: false })).toThrow(/Fix:/)
  })

  it("activates once: adopts rows and deliveries, then writes a signed record", async () => {
    let marker: AuditPruneMarker | undefined
    const batches = [2, 1, 0]
    const store: OutboxActivationStore = { activation: async () => marker, writeActivation: async (next) => { marker = next }, adoptRows: async () => batches.shift()! }
    await expect(activateOutboxSealing(store, keyring, { pageSize: 0 })).rejects.toThrow(/pageSize/)
    await expect(activateOutboxSealing(store, keyring, { pageSize: 201 })).rejects.toThrow(/pageSize/)
    await expect(activateOutboxSealing(store, keyring, { pageSize: 1.5 })).rejects.toThrow(/pageSize/)
    const result = await activateOutboxSealing(store, keyring, { delivery: { adoptSeals: async (_sealer, pageSize) => pageSize }, now: () => 7 })
    expect(result).toEqual({ rows: 3, deliveries: 100, at: 7 })
    expect(marker).toMatchObject({ scope: "@outbox-activation", at: 7, kid: "k1" })
    expect(marker!.mac).toMatch(/^[0-9a-f]{64}$/)
    await expect(activateOutboxSealing(store, keyring)).rejects.toThrow(/already activated/)
  })

  it("can be run again after a crash before the record was written", async () => {
    let marker: AuditPruneMarker | undefined
    let crash = true
    let left = 1
    const store: OutboxActivationStore = { activation: async () => marker, writeActivation: async (next) => { if (crash) throw new Error("crash"); marker = next }, adoptRows: async () => { const adopted = left; left = 0; return adopted } }
    await expect(activateOutboxSealing(store, keyring)).rejects.toThrow("crash")
    expect(marker).toBeUndefined()
    crash = false
    expect(await activateOutboxSealing(store, keyring)).toMatchObject({ rows: 0 })
    expect(marker).toBeDefined()
  })

  function deliveryStore(envelope: EventEnvelope) {
    let current: OutboxDeliveryRecord = { envelope, scopeId, idempotencyKey: "key-1", state: "pending", attempt: 0, claim: null }
    const now = () => new Date("2026-09-10T00:00:00.000Z")
    const store = {
      claim: async (_key: unknown, owner: string, leaseMs: number) => { const next = claimOutboxDelivery(current, { owner, token: "t", leaseMs, now: now() }); if (next) current = next; return next },
      markPublished: async () => (current = markOutboxDeliveryPublished(current, outboxClaimFence(current)!, now())),
      recordFailure: async (_key: unknown, fence: never, code: string, delayMs: number, maxAttempts: number) => (current = recordOutboxDeliveryFailure(current, { fence, code, delayMs, maxAttempts, now: now() })),
    } as unknown as OutboxStore
    return store
  }

  it("dead-letters a refused message, retries one under an unknown key, and publishes a good one without its seal", async () => {
    const published: EventEnvelope[] = []
    const deliver = (envelope: EventEnvelope) => deliverOutboxMessage({ store: deliveryStore(envelope), publisher: { publish: async (sent) => { published.push(sent) } }, key, owner: "relay", leaseMs: 30_000, seals: strict })
    const envelope = await sealedEnvelope()
    expect(await deliver({ ...envelope, payload: { name: "forged" } })).toMatchObject({ outcome: "dead_lettered", record: { lastFailure: { code: "OUTBOX_SEAL_INVALID" } } })
    expect(await deliver({ ...envelope, seal: { ...envelope.seal!, kid: "k9" } })).toMatchObject({ outcome: "retry_scheduled", record: { lastFailure: { code: "OUTBOX_SEAL_KEY_UNKNOWN" } } })
    expect(published).toEqual([])
    expect((await deliver(envelope)).outcome).toBe("published")
    expect(published).toHaveLength(1)
    expect("seal" in published[0]!).toBe(false)
    expect(published[0]).toEqual(createEnvelopeFromOutboxRecord(record))
  })
})
