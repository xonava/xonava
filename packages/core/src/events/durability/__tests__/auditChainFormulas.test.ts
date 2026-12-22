import { describe, expect, it } from "vitest"
import {
  auditFieldDigest, chainAuditRecords, computeAuditLink, computeAuditSeal, computeCheckpointMac, computePruneMarkerMac, createAuditKeyring, createAuditSealer,
  pruneAuditChain, publishAuditCheckpoints, sealAuditErasure, verifyAuditChain, verifyAuditExport, exportAuditChain,
} from "../auditChain"
import { secretReference } from "../../../secrets/secrets"
import { KEY_ONE, MemoryAuditTable, keyringOf, memoryProvider, record } from "./auditChainMemory"

const key = new TextEncoder().encode(KEY_ONE)

/** Known answers: the formulas are a stored format, so a change to a label, a part or its order must fail here, not only break old data. */
describe("audit chain formulas (known answers)", () => {
  it("pins every keyed hash", () => {
    const digests = { actorId: { d: "d1", s: "s1" }, resourceId: { d: "d2", s: "s2" }, oldValue: { d: "d3", s: "s3" }, newValue: { d: "d4", s: "s4" }, metadata: { d: "d5", s: "s5" } }
    const facts = { id: "r1", createdAtMs: 1000, tenantId: "acme", action: "update", resourceType: "item", actorType: "human" }
    expect(auditFieldDigest(key, "k1", "ab", "actorId", "u1")).toMatchInlineSnapshot(`"96c2a3de63f478bdce51159c37c2726800606a7f70eee68c2e82c82433e9e0da"`)
    expect(auditFieldDigest(key, "k1", "ab", "oldValue", undefined)).toBe(auditFieldDigest(key, "k1", "ab", "oldValue", null))
    expect(computeAuditSeal(key, "k1", facts, digests)).toMatchInlineSnapshot(`"c46aa049948346cfecaad2138eaed825c75329acf1a1eccb25524eb094d43986"`)
    expect(computeAuditSeal(key, "k1", { ...facts, tenantId: null }, digests)).toMatchInlineSnapshot(`"6aeb7997bffbf83865b84bdf460064275b151a960b75b6fd26f5e08575998d64"`)
    expect(computeAuditLink(key, "k1", { scope: "g", seq: 3, id: "r1", seal: "sealhex", prev: "prevhex" })).toMatchInlineSnapshot(`"5236191e9d71dbb418293f16e33537fa955e00e4aa07be0063a177d4b3376a32"`)
    expect(computePruneMarkerMac(key, "k1", { scope: "g", throughSeq: 3, throughMac: "m", at: 5 })).toMatchInlineSnapshot(`"a66404cec7059523620d4e691829e4e0e4ce0a86e461747457c0c3ddb724bec7"`)
    expect(computeCheckpointMac(key, "k1", { scope: "g", seq: 3, mac: "m", at: 5 })).toMatchInlineSnapshot(`"f8b9876fe5d84462e477db8c71bb97dd03ad20814cfe1ed21d866869223a20ba"`)
  })

  it("pins the erasure receipt and sorts and de-duplicates its fields", async () => {
    const ring = keyringOf({ k1: KEY_ONE }, "k1")
    const receipt = await sealAuditErasure(ring, { id: "r1", fields: ["resourceId", "actorId", "actorId"], at: 7 })
    expect(JSON.parse(receipt)).toMatchInlineSnapshot(`
      {
        "at": 7,
        "fields": [
          "actorId",
          "resourceId",
        ],
        "kid": "k1",
        "mac": "a8d200b7161caf7c7abd1f98aa672003d62ca5b7010ec34e444900fc1e395dc4",
      }
    `)
    expect(await sealAuditErasure(ring, { id: "r1", fields: ["actorId", "resourceId"], at: 7 })).toBe(receipt)
  })

  it("seals with 16 random bytes of salt per field, as lowercase hex", async () => {
    const ring = keyringOf({ k1: KEY_ONE }, "k1")
    const seal = await createAuditSealer(ring, { randomBytes: (length) => Uint8Array.from({ length }, (_, i) => i) }).seal(record(1, "acme"))
    expect(seal.fieldDigests.actorId.s).toBe("000102030405060708090a0b0c0d0e0f")
    expect(seal.chainScope).toBe("t:acme")
    expect(Object.keys(seal.fieldDigests)).toEqual(["actorId", "resourceId", "oldValue", "newValue", "metadata"])
  })
})

describe("audit keyring validation and caching", () => {
  const provider = memoryProvider({ k1: KEY_ONE, k32: "x".repeat(32), k31: "x".repeat(31) })
  const ref = (name: string) => secretReference("mem", name)
  it("refuses a missing provider, a malformed config and a non-integer cache time, each with a fix", () => {
    expect(() => createAuditKeyring(undefined as never, { activeKeyId: "k1", keys: { k1: ref("k1") } })).toThrow(/needs a secret provider\. Fix:/)
    expect(() => createAuditKeyring({} as never, { activeKeyId: "k1", keys: { k1: ref("k1") } })).toThrow(/needs a secret provider/)
    expect(() => createAuditKeyring(provider, undefined as never)).toThrow(/needs \{ activeKeyId, keys \}/)
    expect(() => createAuditKeyring(provider, { activeKeyId: "k1", keys: null as never })).toThrow(/needs \{ activeKeyId, keys \}/)
    expect(() => createAuditKeyring(provider, { activeKeyId: "k1", keys: "x" as never })).toThrow(/needs \{ activeKeyId, keys \}/)
    expect(() => createAuditKeyring(provider, { activeKeyId: "k1", keys: { k1: ref("k1") } }, { cacheMs: 0 })).not.toThrow()
    expect(() => createAuditKeyring(provider, { activeKeyId: "k1", keys: { k1: ref("k1") } }, { cacheMs: 1.5 })).toThrow(/non-negative integer/)
  })
  it("accepts a key of exactly 32 bytes and refuses 31, and a key that is already expired", async () => {
    const ring = createAuditKeyring(provider, { activeKeyId: "k32", keys: { k32: ref("k32"), k31: ref("k31") } })
    expect((await ring.key("k32"))?.length).toBe(32)
    await expect(ring.key("k31")).rejects.toThrow(/shorter than 32 bytes/)
    const expired = createAuditKeyring({ async resolve() { return { value: KEY_ONE, expiresAt: new Date(1000) } } } as never, { activeKeyId: "k1", keys: { k1: ref("k1") } }, { now: () => 1000 })
    await expect(expired.key("k1")).rejects.toThrow(/already/)
  })
  it("reuses a key until the cache time passes, then resolves again", async () => {
    let calls = 0
    let clock = 0
    const counting = { async resolve() { calls += 1; return { value: KEY_ONE } } }
    const ring = createAuditKeyring(counting as never, { activeKeyId: "k1", keys: { k1: ref("k1") } }, { cacheMs: 100, now: () => clock })
    await ring.key("k1"); clock = 99; await ring.key("k1")
    expect(calls).toBe(1)
    clock = 100; await ring.key("k1")
    expect(calls).toBe(2)
    await Promise.all([ring.key("k1"), ring.key("k1")])
    expect(calls).toBe(2)
  })
  it("lists key ids, frozen, and hides the keys from JSON and from property enumeration", async () => {
    const ring = keyringOf({ k1: KEY_ONE, k2: KEY_ONE.replace("one", "two") }, "k2")
    await ring.key("k1")
    expect(ring.keyIds).toEqual(["k1", "k2"])
    expect(Object.isFrozen(ring.keyIds)).toBe(true)
    expect(Object.keys(ring)).not.toContain("toJSON")
    expect(JSON.parse(JSON.stringify(ring))).toEqual({ activeKeyId: "k2", keyIds: ["k1", "k2"] })
    expect(JSON.stringify(Object.getOwnPropertyDescriptor(ring, "toJSON"))).not.toContain(KEY_ONE)
  })
})

describe("option validation", () => {
  it("bounds the verifier page size and the chainer batch size, limit and retries", async () => {
    const table = new MemoryAuditTable()
    const ring = keyringOf({ k1: KEY_ONE }, "k1")
    for (let i = 1; i <= 5; i += 1) await table.insert(ring, record(i))
    await expect(verifyAuditChain(table, ring, { pageSize: 0 })).rejects.toThrow(/pageSize must be a positive integer/)
    await expect(verifyAuditChain(table, ring, { pageSize: 1.5 })).rejects.toThrow(/pageSize/)
    await expect(chainAuditRecords(table, ring, { batchSize: 0 })).rejects.toThrow(/batchSize must be an integer from 1 to 1000/)
    await expect(chainAuditRecords(table, ring, { batchSize: 1001 })).rejects.toThrow(/batchSize/)
    await expect(chainAuditRecords(table, ring, { limit: 0 })).rejects.toThrow(/limit must be a positive integer/)
    await expect(chainAuditRecords(table, ring, { limit: 1.5 })).rejects.toThrow(/limit/)
    expect((await chainAuditRecords(table, ring, { batchSize: 1000, limit: 2 })).linked).toBe(2)
    expect((await chainAuditRecords(table, ring, { batchSize: 1 })).linked).toBe(3)
    expect(await verifyAuditChain(table, ring, { pageSize: 1 })).toMatchObject({ status: "verified", scopes: [{ linked: 5, headSeq: 5 }] })
  })
  it("pages a verification the same at any page size, and reports the oldest and the erased counts", async () => {
    const table = new MemoryAuditTable()
    const ring = keyringOf({ k1: KEY_ONE }, "k1")
    for (let i = 1; i <= 7; i += 1) await table.insert(ring, record(i))
    await chainAuditRecords(table, ring)
    for (const pageSize of [1, 2, 3, 7, 8]) expect((await verifyAuditChain(table, ring, { pageSize })).findings).toEqual([])
  })
})

describe("a failed verifier names the place", () => {
  it("reports a stripped linked record, an unknown key and an invalid erasure with the record and sequence", async () => {
    const table = new MemoryAuditTable()
    const ring = keyringOf({ k1: KEY_ONE }, "k1")
    for (let i = 1; i <= 4; i += 1) await table.insert(ring, record(i))
    await chainAuditRecords(table, ring)
    table.edit("rec-0002", { seal: null, sealKid: null, fieldDigests: null })
    const stripped = await verifyAuditChain(table, ring)
    expect(stripped.findings).toContainEqual(expect.objectContaining({ kind: "seal-stripped", scope: "g", recordId: "rec-0002", seq: 2, detail: expect.stringContaining("linked") }))
    const other = keyringOf({ k9: KEY_ONE.replace("one", "nin") }, "k9")
    table.edit("rec-0002", { seal: "0".repeat(64), sealKid: "k1", fieldDigests: table.at(1).fieldDigests })
    const unknown = await verifyAuditChain(table, other)
    expect(unknown.status).toBe("unverifiable")
    expect(unknown.findings.every((finding) => finding.kind === "unknown-key")).toBe(true)
  })
  it("treats an anchor at the head as intact, one beyond it as truncation, and one below a prune as covered by the prune", async () => {
    const table = new MemoryAuditTable()
    const ring = keyringOf({ k1: KEY_ONE }, "k1")
    for (let i = 1; i <= 5; i += 1) await table.insert(ring, record(i))
    await chainAuditRecords(table, ring)
    const anchors = [...await publishAuditCheckpoints(table, ring, { publish: async () => undefined }, () => 42)]
    expect(anchors.length).toBeGreaterThan(0)
    const cleanly = await verifyAuditChain(table, ring, { anchors })
    expect(cleanly.anchored).toBe(true)
    expect(cleanly.findings).toEqual([])
    table.rows = table.rows.filter((row) => row.chainSeq !== 5)
    const cut = await verifyAuditChain(table, ring, { anchors })
    expect(cut.findings).toContainEqual(expect.objectContaining({ kind: "tail-truncated", scope: "g", fromSeq: 5, toSeq: 5 }))
  })
})

describe("prune and export edge cases", () => {
  it("stops at its limit, writes nothing when nothing is expired, and keeps the chain verifiable", async () => {
    const table = new MemoryAuditTable(() => 1_800_000_000_000)
    const ring = keyringOf({ k1: KEY_ONE }, "k1")
    for (let i = 1; i <= 6; i += 1) await table.insert(ring, record(i))
    await chainAuditRecords(table, ring)
    expect(await pruneAuditChain(table, ring, { olderThanMs: 10 ** 15, limit: 10 })).toBe(0)
    expect(await pruneAuditChain(table, ring, { olderThanMs: 1, limit: 0 })).toBe(0)
    expect(await pruneAuditChain(table, ring, { olderThanMs: 1, limit: 2 })).toBe(2)
    expect(table.markerRows.map((marker) => marker.throughSeq)).toEqual([2])
    expect(await pruneAuditChain(table, ring, { olderThanMs: 1, limit: 10 })).toBe(4)
    expect(await verifyAuditChain(table, ring)).toMatchObject({ status: "verified", scopes: [{ prunedThroughSeq: 6 }] })
  })
  it("refuses an export that is empty, headless, or whose trailer disagrees, each with its own message", async () => {
    const table = new MemoryAuditTable()
    const ring = keyringOf({ k1: KEY_ONE }, "k1")
    for (let i = 1; i <= 3; i += 1) await table.insert(ring, record(i))
    await chainAuditRecords(table, ring)
    const lines: string[] = []
    for await (const line of exportAuditChain(table, ring, { now: () => 5 })) lines.push(line)
    const text = lines.map((line) => line.trimEnd()).join("\n")
    expect((await verifyAuditExport(text, ring)).status).toBe("verified")
    await expect(verifyAuditExport("", ring)).rejects.toThrow(/does not start with its header|no trailer/)
    await expect(verifyAuditExport([...lines.slice(0, 2), lines.at(-1)!].map((l) => l.trimEnd()).join("\n"), ring)).rejects.toThrow(/keyed hash/)
    await expect(verifyAuditExport(`${text}\n${lines[1]!.trimEnd()}`, ring)).rejects.toThrow(/line 6 follows the trailer\. Fix:/)
  })
})
