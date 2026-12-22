import { describe, expect, it } from "vitest"
import { AUDIT_CHAIN_GENESIS, AUDIT_ERASED_TEXT, chainAuditRecords, computeAuditLink, createAuditKeyring, createAuditSealer, decodeAuditCheckpoints, encodeAuditCheckpoint, exportAuditChain, publishAuditCheckpoints, pruneAuditChain, readAuditExport, sealAuditErasure, signAuditCheckpoint, verifyAuditChain, verifyAuditExport, type AuditCheckpoint, type AuditFindingKind, type AuditKeyring } from "../../index"
import { secretReference } from "../../../secrets/secrets"
import { KEY_ONE, KEY_TWO, MemoryAuditTable, keyringOf, memoryProvider, record } from "./auditChainMemory"

const kinds = (result: { findings: readonly { kind: AuditFindingKind }[] }) => result.findings.map((finding) => finding.kind)

async function filled(count: number, keyring = keyringOf({ k1: KEY_ONE }, "k1"), tenant: string | null = null) {
  const table = new MemoryAuditTable()
  for (let i = 1; i <= count; i += 1) await table.insert(keyring, record(i, tenant))
  await chainAuditRecords(table, keyring)
  return { table, keyring }
}

describe("audit keyring", () => {
  it("validates its configuration and never prints key material", async () => {
    const provider = memoryProvider({ k1: KEY_ONE, short: "tiny" })
    const ref = (key: string) => secretReference("mem", key)
    expect(() => createAuditKeyring(provider, { activeKeyId: "k1", keys: {} })).toThrow(/at least one key/)
    expect(() => createAuditKeyring(provider, { activeKeyId: "missing", keys: { k1: ref("k1") } })).toThrow(/active audit key id/)
    expect(() => createAuditKeyring(provider, { activeKeyId: "bad id", keys: { "bad id": ref("k1") } })).toThrow(/not allowed/)
    expect(() => createAuditKeyring(provider, { activeKeyId: "k1", keys: { k1: ref("k1") } }, { cacheMs: -1 })).toThrow(/cacheMs/)
    const keyring = createAuditKeyring(provider, { activeKeyId: "short", keys: { short: ref("short"), k1: ref("k1") } })
    await expect(keyring.key("short")).rejects.toThrow(/shorter than 32 bytes/)
    await expect(keyring.key("short")).rejects.not.toThrow(/tiny/)
    expect(await keyring.key("unknown")).toBeUndefined()
    const good = keyringOf({ k1: KEY_ONE }, "k1")
    await good.key("k1")
    for (const text of [JSON.stringify(good), String(good), JSON.stringify(Object.entries(good))]) expect(text).not.toContain(KEY_ONE)
    expect(JSON.parse(JSON.stringify(good))).toEqual({ activeKeyId: "k1", keyIds: ["k1"] })
  })

  it("re-resolves a key after the cache time and rejects a key that resolves expired", async () => {
    let now = 1000
    let calls = 0
    const provider = { async resolve() { calls += 1; return { value: KEY_ONE } } }
    const keyring = createAuditKeyring(provider, { activeKeyId: "k1", keys: { k1: secretReference("mem", "k1") } }, { cacheMs: 100, now: () => now })
    await keyring.key("k1"); await keyring.key("k1")
    expect(calls).toBe(1)
    now += 101
    await keyring.key("k1")
    expect(calls).toBe(2)
    const expired = createAuditKeyring({ async resolve() { return { value: KEY_ONE, expiresAt: new Date(5) } } }, { activeKeyId: "k1", keys: { k1: secretReference("mem", "k1") } }, { now: () => 10 })
    await expect(expired.key("k1")).rejects.toThrow(/already expired/)
  })
})

describe("sealing and linking", () => {
  it("produces a verifiable chain, one per scope, numbered from 1", async () => {
    const keyring = keyringOf({ k1: KEY_ONE }, "k1")
    const table = new MemoryAuditTable()
    for (let i = 1; i <= 3; i += 1) await table.insert(keyring, record(i))
    for (let i = 4; i <= 5; i += 1) await table.insert(keyring, record(i, "acme"))
    expect(await chainAuditRecords(table, keyring)).toEqual({ linked: 5, scopes: 2, conflicts: 0 })
    expect(table.rows.filter((row) => row.chainScope === "g").map((row) => row.chainSeq)).toEqual([1, 2, 3])
    expect(table.rows.filter((row) => row.chainScope === "t:acme").map((row) => row.chainSeq)).toEqual([1, 2])
    expect(table.at(1).chainPrev).toBe(AUDIT_CHAIN_GENESIS)
    const result = await verifyAuditChain(table, keyring)
    expect(result).toMatchObject({ status: "verified", findings: [], unprotected: 0, pending: { count: 0 }, anchored: false })
    expect(result.scopes.map((scope) => [scope.scope, scope.headSeq])).toEqual([["g", 3], ["t:acme", 2]])
    expect(await chainAuditRecords(table, keyring)).toEqual({ linked: 0, scopes: 0, conflicts: 0 })
  })

  it("keeps the salt random and the digests keyed: the same personal value seals differently each time", async () => {
    const keyring = keyringOf({ k1: KEY_ONE }, "k1")
    const sealer = createAuditSealer(keyring)
    const a = await sealer.seal(record(1)); const b = await sealer.seal(record(1))
    expect(a.fieldDigests.actorId.s).not.toBe(b.fieldDigests.actorId.s)
    expect(a.fieldDigests.actorId.d).not.toBe(b.fieldDigests.actorId.d)
    expect(a.fieldDigests.actorId.s).not.toBe(a.fieldDigests.oldValue.s)
    expect(JSON.stringify(a)).not.toContain("user-1")
  })

  it("a record that fails its own seal is not linked, and is reported as forged while pending", async () => {
    const { table, keyring } = await filled(0)
    await table.insert(keyring, record(1)); await table.insert(keyring, record(2))
    table.edit("rec-0001", { action: "delete" })
    expect(await chainAuditRecords(table, keyring)).toMatchObject({ linked: 1 })
    expect(table.rows.find((row) => row.id === "rec-0001")!.chainSeq).toBeNull()
    const result = await verifyAuditChain(table, keyring)
    expect(result.findings).toEqual([expect.objectContaining({ kind: "forged-pending", recordId: "rec-0001", fields: ["structure"] })])
    expect(result.pending.count).toBe(1)
  })

  it("refuses to extend a chain whose newest link fails verification", async () => {
    const { table, keyring } = await filled(3)
    table.edit("rec-0003", { chainMac: "f".repeat(64) })
    await table.insert(keyring, record(4))
    await expect(chainAuditRecords(table, keyring)).rejects.toThrow(/not extended.*sequence 3/)
  })

  it("two chainers that overlap link every record once: the loser retries from the new head", async () => {
    const keyring = keyringOf({ k1: KEY_ONE }, "k1")
    const table = new MemoryAuditTable()
    for (let i = 1; i <= 10; i += 1) await table.insert(keyring, record(i))
    const first = chainAuditRecords(table, keyring, { batchSize: 3 })
    const second = chainAuditRecords(table, keyring, { batchSize: 4 })
    const results = await Promise.all([first, second])
    expect(results[0].linked + results[1].linked).toBeGreaterThanOrEqual(10)
    expect(table.rows.map((row) => row.chainSeq).sort((a, b) => a! - b!)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10])
    expect((await verifyAuditChain(table, keyring)).status).toBe("verified")
  })
})

describe("what the verifier names", () => {
  it("an edit of each covered field names the record and the field", async () => {
    for (const [patch, fields] of [
      [{ oldValue: { name: "other" } }, ["oldValue"]], [{ newValue: { name: "other" } }, ["newValue"]], [{ metadata: { n: 99 } }, ["metadata"]], [{ actorId: "mallory" }, ["actorId"]], [{ resourceId: "item-x" }, ["resourceId"]],
      [{ action: "delete" }, ["structure"]], [{ createdAtMs: 5 }, ["structure"]], [{ resourceType: "other" }, ["structure"]], [{ actorType: "service" }, ["structure"]], [{ id: "rec-9999" }, ["structure"]],
    ] as const) {
      const { table, keyring } = await filled(3)
      table.edit("rec-0002", patch)
      const result = await verifyAuditChain(table, keyring)
      expect(result.status, JSON.stringify(patch)).toBe("tampered")
      const edited = result.findings.find((finding) => finding.kind === "record-edited")!
      expect(edited, JSON.stringify(patch)).toMatchObject({ scope: "g", seq: 2, fields })
    }
  })

  it("moving a record to another tenant is an edit of its structure and scope", async () => {
    const { table, keyring } = await filled(3)
    table.edit("rec-0002", { tenantId: "acme" })
    expect((await verifyAuditChain(table, keyring)).findings).toContainEqual(expect.objectContaining({ kind: "record-edited", seq: 2, fields: expect.arrayContaining(["structure", "scope"]) }))
  })

  it("a deleted record in the middle, at the start, and several in a row are gaps with their numbers", async () => {
    const middle = await filled(5)
    middle.table.rows = middle.table.rows.filter((row) => row.id !== "rec-0003")
    expect((await verifyAuditChain(middle.table, middle.keyring)).findings).toEqual([expect.objectContaining({ kind: "chain-gap", fromSeq: 3, toSeq: 3 })])
    const start = await filled(5)
    start.table.rows = start.table.rows.filter((row) => row.chainSeq! > 2)
    expect((await verifyAuditChain(start.table, start.keyring)).findings).toEqual([expect.objectContaining({ kind: "chain-gap", fromSeq: 1, toSeq: 2 })])
    const several = await filled(6)
    several.table.rows = several.table.rows.filter((row) => ![2, 3, 4].includes(row.chainSeq!))
    expect((await verifyAuditChain(several.table, several.keyring)).findings).toEqual([expect.objectContaining({ kind: "chain-gap", fromSeq: 2, toSeq: 4 })])
  })

  it("reordering two records is a link failure at both", async () => {
    const { table, keyring } = await filled(4)
    table.edit("rec-0002", { chainSeq: 3 }); table.edit("rec-0003", { chainSeq: 2 })
    const result = await verifyAuditChain(table, keyring)
    expect(result.status).toBe("tampered")
    expect(result.findings.filter((finding) => finding.kind === "link-invalid").map((finding) => finding.recordId).sort()).toEqual(["rec-0002", "rec-0003"])
  })

  it("an inserted record without the key fails: forged link, forged seal, or copied link", async () => {
    const { table, keyring } = await filled(3)
    const donor = table.at(3)
    table.rows.push({ ...donor, id: "forged-1", chainSeq: 4, chainPrev: donor.chainMac, chainMac: "a".repeat(64) })
    const forgedLink = await verifyAuditChain(table, keyring)
    expect(forgedLink.status).toBe("tampered")
    expect(forgedLink.findings).toContainEqual(expect.objectContaining({ kind: "link-invalid", seq: 4, recordId: "forged-1" }))
    table.rows.pop()
    table.rows.push({ ...donor, id: "forged-2", chainSeq: null, chainPrev: null, chainMac: null, chainKid: null })
    expect(kinds(await verifyAuditChain(table, keyring))).toContain("forged-pending")
    table.rows.pop()
    table.rows.push({ ...donor, id: "forged-3", chainSeq: 4 })
    expect(kinds(await verifyAuditChain(table, keyring))).toEqual(expect.arrayContaining(["record-edited", "link-invalid"]))
  })

  it("stripping the seal of a linked record is reported, not read as an unprotected legacy record", async () => {
    const { table, keyring } = await filled(3)
    table.edit("rec-0002", { seal: null, sealKid: null, fieldDigests: null })
    expect((await verifyAuditChain(table, keyring)).findings).toContainEqual(expect.objectContaining({ kind: "seal-stripped", seq: 2 }))
  })

  it("a link whose previous value was replaced is a break at that link", async () => {
    const { table, keyring } = await filled(3)
    const two = table.at(2)
    const key = (await keyring.key("k1"))!
    // Re-linking record 3 against a different previous value, with a key the attacker does not have, is impossible: simulate the stored fields changing.
    table.edit(table.at(3).id, { chainPrev: "b".repeat(64) })
    expect(kinds(await verifyAuditChain(table, keyring))).toContain("link-invalid")
    expect(key.length).toBeGreaterThanOrEqual(32)
    expect(two.chainMac).toMatch(/^[0-9a-f]{64}$/)
  })

  it("records without a seal are unprotected, never tampered, and the status stays verified", async () => {
    const { table, keyring } = await filled(2)
    table.insertLegacy("legacy-1"); table.insertLegacy("legacy-2")
    expect(await verifyAuditChain(table, keyring)).toMatchObject({ status: "verified", unprotected: 2, findings: [] })
  })

  it("a record sealed with an unknown key is unverifiable, not tampered", async () => {
    const { table } = await filled(2)
    const other = keyringOf({ k2: KEY_TWO }, "k2")
    const result = await verifyAuditChain(table, other)
    expect(result.status).toBe("unverifiable")
    expect(new Set(kinds(result))).toEqual(new Set(["unknown-key"]))
  })

  it("the wrong key under a known id reads as tampering", async () => {
    const { table } = await filled(2)
    expect((await verifyAuditChain(table, keyringOf({ k1: KEY_TWO }, "k1"))).status).toBe("tampered")
  })
})

describe("anchors and tail truncation", () => {
  it("without an anchor, deleting the newest records is not detected; with one it is, with the numbers", async () => {
    const { table, keyring } = await filled(5)
    const published: AuditCheckpoint[] = []
    await publishAuditCheckpoints(table, keyring, { publish: async (checkpoint) => { published.push(checkpoint) } }, () => 42)
    table.rows = table.rows.filter((row) => row.chainSeq! <= 3)
    expect(await verifyAuditChain(table, keyring)).toMatchObject({ status: "verified", anchored: false })
    const withAnchor = await verifyAuditChain(table, keyring, { anchors: published })
    expect(withAnchor).toMatchObject({ status: "tampered", anchored: true, findings: [expect.objectContaining({ kind: "tail-truncated", fromSeq: 4, toSeq: 5 })] })
  })

  it("an anchor disagrees with a rewritten link, and a forged or edited anchor is itself a finding", async () => {
    const { table, keyring } = await filled(4)
    const anchor = await signAuditCheckpoint(keyring, { scope: "g", seq: 4, mac: table.at(4).chainMac!, at: 1 })
    expect((await verifyAuditChain(table, keyring, { anchors: [anchor] })).status).toBe("verified")
    expect(kinds(await verifyAuditChain(table, keyring, { anchors: [{ ...anchor, mac: "c".repeat(64) }] }))).toEqual(["anchor-invalid"])
    expect(kinds(await verifyAuditChain(table, keyring, { anchors: [{ ...anchor, seq: 9 }] }))).toEqual(["anchor-invalid"])
    const stale = await signAuditCheckpoint(keyring, { scope: "g", seq: 4, mac: "d".repeat(64), at: 1 })
    expect(kinds(await verifyAuditChain(table, keyring, { anchors: [stale] }))).toEqual(["anchor-mismatch"])
  })

  it("an anchor of a scope whose records are all gone is still checked", async () => {
    const { table, keyring } = await filled(2)
    const anchor = await signAuditCheckpoint(keyring, { scope: "g", seq: 2, mac: table.at(2).chainMac!, at: 1 })
    table.rows = []
    expect((await verifyAuditChain(table, keyring, { anchors: [anchor] })).findings).toEqual([expect.objectContaining({ kind: "tail-truncated", fromSeq: 1, toSeq: 2 })])
  })

  it("checkpoints round trip through their line format and reject malformed lines", async () => {
    const { table, keyring } = await filled(2)
    const lines: string[] = []
    await publishAuditCheckpoints(table, keyring, { publish: async (checkpoint) => { lines.push(encodeAuditCheckpoint(checkpoint)) } })
    const decoded = decodeAuditCheckpoints(`${lines.join("\n")}\n\n`)
    expect(decoded).toHaveLength(1)
    expect((await verifyAuditChain(table, keyring, { anchors: decoded })).anchored).toBe(true)
    expect(() => decodeAuditCheckpoints("{\"scope\":1}")).toThrow(/malformed/)
    expect(() => decodeAuditCheckpoints("not json")).toThrow()
  })
})

describe("prune", () => {
  it("prunes an expired prefix with a marker, verifies afterwards, and a deletion without a marker is a gap", async () => {
    const { table, keyring } = await filled(6)
    const clock = 1_700_000_000_000 + 3500 // records 1..3 are older than 1 s before this
    const store = new MemoryAuditTable(() => clock + 1000)
    store.rows = table.rows
    const deleted = await pruneAuditChain(store, keyring, { olderThanMs: 1000, limit: 100 }, () => 7)
    expect(deleted).toBe(3)
    const result = await verifyAuditChain(store, keyring)
    expect(result).toMatchObject({ status: "verified", scopes: [expect.objectContaining({ prunedThroughSeq: 3, headSeq: 6, linked: 3 })] })
    // Chaining continues from the remaining head; deleting more without a marker is detected.
    await store.insert(keyring, record(7)); await chainAuditRecords(store, keyring)
    expect(store.at(7).chainSeq).toBe(7)
    store.rows = store.rows.filter((row) => row.chainSeq !== 5)
    expect((await verifyAuditChain(store, keyring)).findings).toEqual([expect.objectContaining({ kind: "chain-gap", fromSeq: 5, toSeq: 5 })])
  })

  it("only prunes a prefix: an old record behind a newer one stays", async () => {
    const keyring = keyringOf({ k1: KEY_ONE }, "k1")
    const table = new MemoryAuditTable(() => 1_700_000_000_000 + 10_000)
    await table.insert(keyring, record(1)); await table.insert(keyring, { ...record(2), occurredAt: new Date(1_700_000_009_500) }); await table.insert(keyring, record(3))
    table.rows = table.rows.map((row) => row)
    await chainAuditRecords(table, keyring)
    // Linking order is creation order: 1, 3 (older than 2? 3 is at +3 s), 2.
    const order = table.rows.sort((a, b) => a.chainSeq! - b.chainSeq!).map((row) => row.id)
    expect(await pruneAuditChain(table, keyring, { olderThanMs: 2000, limit: 100 })).toBe(2)
    expect(table.rows.map((row) => row.id)).toEqual(order.slice(2))
  })

  it("respects the limit, keeps unlinked sealed records, and deletes expired unprotected ones", async () => {
    const { table, keyring } = await filled(4)
    table.insertLegacy("legacy-1")
    await table.insert(keyring, record(5))
    const store = new MemoryAuditTable(() => 2_000_000_000_000)
    store.rows = table.rows
    expect(await pruneAuditChain(store, keyring, { olderThanMs: 1, limit: 2 })).toBe(2)
    expect(await pruneAuditChain(store, keyring, { olderThanMs: 1, limit: 100 })).toBe(3)
    expect(store.rows.map((row) => row.id)).toEqual(["rec-0005"])
    expect(store.markerRows.map((marker) => marker.throughSeq)).toEqual([1, 4])
    expect((await verifyAuditChain(store, keyring)).status).toBe("verified")
  })

  it("a forged marker is a finding and does not excuse missing records", async () => {
    const { table, keyring } = await filled(4)
    table.rows = table.rows.filter((row) => row.chainSeq! > 2)
    table.markerRows.push({ scope: "g", throughSeq: 2, throughMac: "e".repeat(64), at: 1, kid: "k1", mac: "f".repeat(64) })
    const result = await verifyAuditChain(table, keyring)
    expect(kinds(result)).toEqual(expect.arrayContaining(["marker-invalid", "chain-gap"]))
  })

  it("a marker cannot be moved to cover more records than were pruned", async () => {
    const { table, keyring } = await filled(5)
    const store = new MemoryAuditTable(() => 1_700_000_000_000 + 2500 + 1000)
    store.rows = table.rows
    await pruneAuditChain(store, keyring, { olderThanMs: 1000, limit: 100 })
    const marker = store.markerRows[0]!
    store.markerRows[0] = { ...marker, throughSeq: marker.throughSeq + 2 }
    store.rows = store.rows.filter((row) => row.chainSeq! !== marker.throughSeq + 1)
    expect(kinds(await verifyAuditChain(store, keyring))).toContain("marker-invalid")
  })

  it("chains on from a marker when every linked record was pruned", async () => {
    const { table, keyring } = await filled(3)
    const store = new MemoryAuditTable(() => 2_000_000_000_000)
    store.rows = table.rows
    await pruneAuditChain(store, keyring, { olderThanMs: 1, limit: 100 })
    expect(store.rows).toHaveLength(0)
    await store.insert(keyring, record(4)); await chainAuditRecords(store, keyring)
    expect(store.at(4)).toMatchObject({ chainSeq: 4, chainPrev: store.markerRows[0]!.throughMac })
    expect((await verifyAuditChain(store, keyring)).status).toBe("verified")
  })
})

describe("erasure keeps the chain verifiable", () => {
  async function erase(table: MemoryAuditTable, keyring: AuditKeyring, id: string, fields: ("actorId" | "resourceId" | "oldValue" | "newValue" | "metadata")[]) {
    const receipt = await sealAuditErasure(keyring, { id, fields, at: 5 })
    const blank = { actorId: AUDIT_ERASED_TEXT, resourceId: AUDIT_ERASED_TEXT, oldValue: null, newValue: null, metadata: null }
    const digests = Object.fromEntries(Object.entries(table.rows.find((row) => row.id === id)!.fieldDigests!).map(([field, digest]) => [field, (fields as string[]).includes(field) ? { d: digest.d } : digest]))
    table.edit(id, { ...Object.fromEntries(fields.map((field) => [field, blank[field]])), fieldDigests: digests, erased: receipt } as never)
    return receipt
  }

  it("blanking personal fields with a receipt leaves seal, link and chain valid, and the verifier counts them", async () => {
    const { table, keyring } = await filled(3)
    await erase(table, keyring, "rec-0002", ["actorId", "oldValue", "newValue", "metadata"])
    const digests = table.at(2).fieldDigests!
    expect(digests.actorId).toEqual({ d: expect.stringMatching(/^[0-9a-f]{64}$/) })
    expect(digests.resourceId!.s).toBeTruthy()
    const result = await verifyAuditChain(table, keyring)
    expect(result).toMatchObject({ status: "verified", erased: 1 })
  })

  it("blanking without a valid receipt is reported", async () => {
    const { table, keyring } = await filled(3)
    table.edit("rec-0002", { oldValue: null, newValue: null })
    expect(kinds(await verifyAuditChain(table, keyring))).toEqual(["record-edited"])
    table.edit("rec-0002", { oldValue: null, newValue: null, erased: JSON.stringify({ fields: ["oldValue", "newValue"], at: 5, kid: "k1", mac: "0".repeat(64) }) })
    expect(kinds(await verifyAuditChain(table, keyring))).toContain("erasure-invalid")
    table.edit("rec-0002", { erased: "not json" })
    expect(kinds(await verifyAuditChain(table, keyring))).toContain("erasure-invalid")
  })

  it("a receipt covers only the fields it names, for the record it names", async () => {
    const { table, keyring } = await filled(3)
    const receipt = await erase(table, keyring, "rec-0002", ["oldValue"])
    table.edit("rec-0002", { newValue: { name: "changed" } })
    expect((await verifyAuditChain(table, keyring)).findings).toContainEqual(expect.objectContaining({ kind: "record-edited", fields: ["newValue"] }))
    const { table: other } = await filled(3)
    other.edit("rec-0001", { oldValue: null, erased: receipt })
    expect(kinds(await verifyAuditChain(other, keyring))).toContain("erasure-invalid")
  })

  it("a receipt over a field that still holds content is invalid", async () => {
    const { table, keyring } = await filled(3)
    const receipt = await sealAuditErasure(keyring, { id: "rec-0002", fields: ["oldValue"], at: 5 })
    table.edit("rec-0002", { erased: receipt })
    expect(kinds(await verifyAuditChain(table, keyring))).toContain("erasure-invalid")
  })

  it("an erased field cannot be brute-forced from its digest without the key: the digest is keyed and salted", async () => {
    const { table, keyring } = await filled(2)
    const row = table.at(1)
    const key = (await keyring.key("k1"))!
    const { auditFieldDigest } = await import("../../index")
    const { d, s } = row.fieldDigests!.actorId!
    expect(auditFieldDigest(key, "k1", s!, "actorId", "user-1")).toBe(d)
    expect(auditFieldDigest(new Uint8Array(32), "k1", s!, "actorId", "user-1")).not.toBe(d)
    expect(auditFieldDigest(key, "k1", "00".repeat(16), "actorId", "user-1")).not.toBe(d)
  })
})

describe("key rotation", () => {
  it("old records verify under their old key id after the active key moves, and a keyring without the old id cannot verify them", async () => {
    const both = { k1: KEY_ONE, k2: KEY_TWO }
    const table = new MemoryAuditTable()
    const first = keyringOf({ k1: KEY_ONE }, "k1")
    await table.insert(first, record(1)); await table.insert(first, record(2)); await chainAuditRecords(table, first)
    const second = keyringOf(both, "k2")
    await table.insert(second, record(3)); await chainAuditRecords(table, second)
    expect(table.rows.map((row) => [row.sealKid, row.chainKid])).toEqual([["k1", "k1"], ["k1", "k1"], ["k2", "k2"]])
    expect((await verifyAuditChain(table, second)).status).toBe("verified")
    expect((await verifyAuditChain(table, keyringOf({ k2: KEY_TWO }, "k2"))).status).toBe("unverifiable")
    // Swapping the key id on a record does not let a record verify under another key.
    table.edit("rec-0003", { sealKid: "k1" })
    expect((await verifyAuditChain(table, second)).status).toBe("tampered")
  })
})

describe("signed export", () => {
  async function exported(table: MemoryAuditTable, keyring: AuditKeyring): Promise<string> {
    let text = ""
    for await (const line of exportAuditChain(table, keyring, { now: () => 9 })) text += line
    return text
  }

  it("verifies on its own and agrees with the database verifier", async () => {
    const { table, keyring } = await filled(5, undefined, null)
    await table.insert(keyring, record(6, "acme"))
    const text = await exported(table, keyring)
    expect(text.trim().split("\n")).toHaveLength(1 + 5 + 1 + 1)
    expect(await verifyAuditExport(text, keyring)).toMatchObject({ status: "verified", pending: { count: 1 } })
    table.edit("rec-0004", { newValue: { name: "x" } })
    const fromDatabase = await verifyAuditChain(table, keyring)
    const fromExport = await verifyAuditExport(await exported(table, keyring), keyring)
    expect(fromExport.findings).toEqual(fromDatabase.findings)
  })

  it("rejects an edited, removed, reordered, appended or cut-off line, and a wrong key", async () => {
    const { table, keyring } = await filled(4)
    const lines = (await exported(table, keyring)).trim().split("\n")
    const join = (list: string[]) => `${list.join("\n")}\n`
    await expect(verifyAuditExport(join(lines.map((line, i) => (i === 2 ? line.replace("old-2", "old-9") : line))), keyring)).rejects.toThrow(/line 3.*keyed hash/)
    await expect(verifyAuditExport(join(lines.filter((_, i) => i !== 2)), keyring)).rejects.toThrow(/keyed hash/)
    await expect(verifyAuditExport(join([lines[0]!, lines[2]!, lines[1]!, ...lines.slice(3)]), keyring)).rejects.toThrow(/keyed hash/)
    await expect(verifyAuditExport(join(lines.slice(0, -1)), keyring)).rejects.toThrow(/no trailer/)
    await expect(verifyAuditExport(join([...lines, lines[1]!]), keyring)).rejects.toThrow(/follows the trailer|keyed hash/)
    await expect(verifyAuditExport(join(lines.slice(1)), keyring)).rejects.toThrow()
    await expect(verifyAuditExport(join(lines), keyringOf({ k1: KEY_TWO }, "k1"))).rejects.toThrow(/keyed hash/)
    expect((await readAuditExport(join(lines), keyring)).counts).toEqual({ records: 4, pending: 0, markers: 0, unsealed: 0 })
  })

  it("never contains a key", async () => {
    const { table, keyring } = await filled(2)
    expect(await exported(table, keyring)).not.toContain(KEY_ONE)
  })
})

describe("an attacker who holds the key", () => {
  it("can rewrite the chain and nothing here detects it: this is the stated limit, and an anchor held elsewhere is the only defence", async () => {
    const { table, keyring } = await filled(3)
    const anchor = await signAuditCheckpoint(keyring, { scope: "g", seq: 3, mac: table.at(3).chainMac!, at: 1 })
    // Forge: delete record 2, edit record 3, re-seal and re-link everything with the stolen key.
    const forged = new MemoryAuditTable()
    const original = table.rows.filter((row) => row.id !== "rec-0002")
    for (const row of original) await forged.insert(keyring, { ...record(Number(row.id.slice(4))), newValue: { name: row.id === "rec-0003" ? "rewritten" : `new-${Number(row.id.slice(4))}` } })
    await chainAuditRecords(forged, keyring)
    expect((await verifyAuditChain(forged, keyring)).status).toBe("verified")
    // The anchor published before the attack still disagrees with the rewritten chain.
    expect((await verifyAuditChain(forged, keyring, { anchors: [anchor] })).status).toBe("tampered")
    expect(computeAuditLink).toBeTypeOf("function")
  })
})
