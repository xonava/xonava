import { describe, expect, it } from "vitest"
import {
  chainAuditRecords, decodeAuditCheckpoints, encodeAuditCheckpoint, exportAuditChain, publishAuditCheckpoints, pruneAuditChain, sealAuditErasure, signAuditCheckpoint,
  verifyAuditChain, verifyAuditExport, verifyAuditCheckpoint, verifyAuditPruneMarker, type AuditChainWriter, type AuditCheckpoint,
} from "../auditChain"
import { KEY_ONE, KEY_TWO, MemoryAuditTable, keyringOf, record } from "./auditChainMemory"

const ring = keyringOf({ k1: KEY_ONE }, "k1")
async function chained(count = 5) {
  const table = new MemoryAuditTable()
  for (let i = 1; i <= count; i += 1) await table.insert(ring, record(i))
  await chainAuditRecords(table, ring)
  return table
}

/** Whole findings are pinned: kind, scope, record, sequence, fields and the sentence the operator reads. */
describe("findings name the place exactly", () => {
  it("an edit names the record, the sequence and the changed fields", async () => {
    const table = await chained()
    table.edit("rec-0002", { newValue: { x: 1 }, tenantId: "other" })
    expect((await verifyAuditChain(table, ring)).findings).toMatchInlineSnapshot(`
      [
        {
          "detail": "Record rec-0002 no longer matches its seal in: newValue, structure, scope.",
          "fields": [
            "newValue",
            "structure",
            "scope",
          ],
          "kind": "record-edited",
          "recordId": "rec-0002",
          "scope": "g",
          "seq": 2,
        },
      ]
    `)
  })
  it("a stripped seal is reported by state (linked or unlinked)", async () => {
    const table = await chained(3)
    table.edit("rec-0002", { seal: null })
    await table.insert(ring, record(9))
    table.edit("rec-0009", { sealKid: null })
    const result = await verifyAuditChain(table, ring)
    expect(result.findings).toMatchInlineSnapshot(`
      [
        {
          "detail": "Record rec-0002 is linked but has no complete seal.",
          "kind": "seal-stripped",
          "recordId": "rec-0002",
          "scope": "g",
          "seq": 2,
        },
        {
          "detail": "Record rec-0009 is unlinked but has no complete seal.",
          "kind": "seal-stripped",
          "recordId": "rec-0009",
          "scope": "g",
        },
      ]
    `)
    expect(result.status).toBe("tampered")
  })
  it("a forged unlinked record is forged-pending, not an edit", async () => {
    const table = await chained(2)
    await table.insert(ring, record(7))
    table.edit("rec-0007", { action: "delete" })
    expect((await verifyAuditChain(table, ring)).findings).toMatchInlineSnapshot(`
      [
        {
          "detail": "Record rec-0007 no longer matches its seal in: structure.",
          "fields": [
            "structure",
          ],
          "kind": "forged-pending",
          "recordId": "rec-0007",
          "scope": "g",
        },
      ]
    `)
  })
  it("a removed record is a gap with its range; a changed prev is a break; a changed mac is an invalid link", async () => {
    const gap = await chained()
    gap.rows = gap.rows.filter((row) => row.chainSeq !== 2 && row.chainSeq !== 3)
    expect((await verifyAuditChain(gap, ring)).findings).toMatchInlineSnapshot(`
      [
        {
          "detail": "Sequence 2 to 3 of scope g is missing: linked records were deleted before record rec-0004.",
          "fromSeq": 2,
          "kind": "chain-gap",
          "scope": "g",
          "toSeq": 3,
        },
      ]
    `)
    const brk = await chained()
    brk.edit("rec-0003", { chainPrev: "f".repeat(64) })
    expect((await verifyAuditChain(brk, ring)).findings).toMatchInlineSnapshot(`
      [
        {
          "detail": "Link 3 of scope g (record rec-0003) does not match its keyed hash: it was edited, forged, re-numbered or reordered.",
          "kind": "link-invalid",
          "recordId": "rec-0003",
          "scope": "g",
          "seq": 3,
        },
      ]
    `)
    const link = await chained()
    link.edit("rec-0004", { chainMac: "e".repeat(64) })
    expect((await verifyAuditChain(link, ring)).findings).toMatchInlineSnapshot(`
      [
        {
          "detail": "Link 4 of scope g (record rec-0004) does not match its keyed hash: it was edited, forged, re-numbered or reordered.",
          "kind": "link-invalid",
          "recordId": "rec-0004",
          "scope": "g",
          "seq": 4,
        },
        {
          "detail": "Link 5 of scope g (record rec-0005) does not continue from the link before it: that record was replaced or altered.",
          "kind": "chain-break",
          "recordId": "rec-0005",
          "scope": "g",
          "seq": 5,
        },
      ]
    `)
    const half = await chained()
    half.edit("rec-0004", { chainMac: null })
    expect((await verifyAuditChain(half, ring)).findings).toMatchInlineSnapshot(`
      [
        {
          "detail": "Link 4 of scope g has incomplete chain fields.",
          "kind": "link-invalid",
          "recordId": "rec-0004",
          "scope": "g",
          "seq": 4,
        },
        {
          "detail": "Link 5 of scope g (record rec-0005) does not continue from the link before it: that record was replaced or altered.",
          "kind": "chain-break",
          "recordId": "rec-0005",
          "scope": "g",
          "seq": 5,
        },
      ]
    `)
    const noSeal = await chained()
    noSeal.edit("rec-0004", { seal: null, sealKid: null, fieldDigests: null, chainPrev: null })
    expect((await verifyAuditChain(noSeal, ring)).findings).toMatchInlineSnapshot(`
      [
        {
          "detail": "Record rec-0004 is linked but has no complete seal.",
          "kind": "seal-stripped",
          "recordId": "rec-0004",
          "scope": "g",
          "seq": 4,
        },
      ]
    `)
  })
  it("an unknown key is named for the seal and for the link, and is unverifiable rather than tampered", async () => {
    const table = await chained(2)
    const second = keyringOf({ k1: KEY_ONE, k2: KEY_TWO }, "k2")
    await table.insert(second, record(3))
    await chainAuditRecords(table, second)
    const onlyOne = await verifyAuditChain(table, ring)
    expect(onlyOne.status).toBe("unverifiable")
    expect(onlyOne.findings).toMatchInlineSnapshot(`
      [
        {
          "detail": "Record rec-0003 is sealed with key "k2", which this keyring does not have.",
          "kind": "unknown-key",
          "recordId": "rec-0003",
          "scope": "g",
          "seq": 3,
        },
        {
          "detail": "Link 3 of scope g names key "k2", which this keyring does not have.",
          "kind": "unknown-key",
          "recordId": "rec-0003",
          "scope": "g",
          "seq": 3,
        },
      ]
    `)
    table.edit("rec-0003", { sealKid: "k1", seal: table.at(1).seal, fieldDigests: table.at(1).fieldDigests })
    expect((await verifyAuditChain(table, ring)).findings.map((finding) => finding.kind)).toContain("unknown-key")
  })
  it("anchors: a stale mac, a forged signature and a short chain", async () => {
    const table = await chained()
    const anchors = [...await publishAuditCheckpoints(table, ring, { publish: async () => undefined }, () => 9)]
    expect(anchors).toHaveLength(1)
    const anchor = anchors[0]!
    expect(await verifyAuditChain(table, ring, { anchors })).toMatchObject({ anchored: true, status: "verified" })
    expect((await verifyAuditChain(table, ring, { anchors: [{ ...anchor, mac: "a".repeat(64) }] })).findings).toMatchInlineSnapshot(`
      [
        {
          "detail": "The anchor for scope g at sequence 5 fails its keyed hash; the anchor store may have been altered.",
          "kind": "anchor-invalid",
          "scope": "g",
          "seq": 5,
        },
      ]
    `)
    expect((await verifyAuditChain(table, ring, { anchors: [{ ...anchor, sig: "a".repeat(64) }] })).findings).toMatchInlineSnapshot(`
      [
        {
          "detail": "The anchor for scope g at sequence 5 fails its keyed hash; the anchor store may have been altered.",
          "kind": "anchor-invalid",
          "scope": "g",
          "seq": 5,
        },
      ]
    `)
    const older = await signAuditCheckpoint(ring, { scope: "g", seq: 2, mac: table.at(2).chainMac!, at: 1 })
    expect((await verifyAuditChain(table, ring, { anchors: [older, anchor] })).findings).toEqual([])
    expect((await verifyAuditChain(table, ring, { anchors: [anchor, older] })).findings).toEqual([])
    const wrongOlder = await signAuditCheckpoint(ring, { scope: "g", seq: 2, mac: "b".repeat(64), at: 1 })
    expect((await verifyAuditChain(table, ring, { anchors: [wrongOlder] })).findings.map((finding) => finding.kind)).toEqual(["anchor-mismatch"])
    table.rows = table.rows.filter((row) => (row.chainSeq ?? 0) <= 3)
    expect((await verifyAuditChain(table, ring, { anchors })).findings).toMatchInlineSnapshot(`
      [
        {
          "detail": "The anchor reaches sequence 5 of scope g but the table ends at 3: the newest 2 link(s) were deleted.",
          "fromSeq": 4,
          "kind": "tail-truncated",
          "scope": "g",
          "toSeq": 5,
        },
      ]
    `)
    const ahead = await signAuditCheckpoint(ring, { scope: "t:nobody", seq: 4, mac: "c".repeat(64), at: 1 })
    expect((await verifyAuditChain(table, ring, { anchors: [ahead] })).findings).toMatchInlineSnapshot(`
      [
        {
          "detail": "The anchor reaches sequence 4 of scope t:nobody but the table ends at 0: the newest 4 link(s) were deleted.",
          "fromSeq": 1,
          "kind": "tail-truncated",
          "scope": "t:nobody",
          "toSeq": 4,
        },
      ]
    `)
  })
  it("a prune marker that does not verify is named, and a verified one moves the floor", async () => {
    const table = await chained(6)
    await pruneAuditChain(table, ring, { olderThanMs: 1, limit: 3 })
    const marker = table.markerRows[0]!
    expect(await verifyAuditPruneMarker(marker, ring)).toBe(true)
    expect(await verifyAuditPruneMarker({ ...marker, mac: "0".repeat(64) }, ring)).toBe(false)
    expect(await verifyAuditPruneMarker({ ...marker, kid: "gone" }, ring)).toBe(false)
    const ok = await verifyAuditChain(table, ring)
    expect(ok).toMatchObject({ status: "verified", scopes: [{ scope: "g", prunedThroughSeq: 3, linked: 3, headSeq: 6 }] })
    table.markerRows[0] = { ...marker, mac: "0".repeat(64) }
    expect((await verifyAuditChain(table, ring)).findings).toMatchInlineSnapshot(`
      [
        {
          "detail": "The prune marker through sequence 3 of scope g fails its keyed hash.",
          "kind": "marker-invalid",
          "scope": "g",
          "seq": 3,
        },
        {
          "detail": "Sequence 1 to 3 of scope g is missing: linked records were deleted before record rec-0004.",
          "fromSeq": 1,
          "kind": "chain-gap",
          "scope": "g",
          "toSeq": 3,
        },
      ]
    `)
    table.markerRows[0] = marker
    table.markerRows.push({ ...marker, throughSeq: 1, throughMac: table.at(4).chainPrev! })
    expect((await verifyAuditChain(table, ring)).scopes[0]).toMatchObject({ prunedThroughSeq: 3 })
  })
  it("a prune of everything leaves the head at the marker and the next link continues from it", async () => {
    const table = await chained(3)
    expect(await pruneAuditChain(table, ring, { olderThanMs: 1, limit: 10 })).toBe(3)
    expect(await verifyAuditChain(table, ring)).toMatchObject({ status: "verified", scopes: [{ linked: 0, headSeq: 3, prunedThroughSeq: 3 }] })
    await table.insert(ring, record(8))
    expect(await chainAuditRecords(table, ring)).toEqual({ linked: 1, scopes: 1, conflicts: 0 })
    expect(table.at(4).chainPrev).toBe(table.markerRows[0]!.throughMac)
    expect((await verifyAuditChain(table, ring)).findings).toEqual([])
  })
})

describe("erasure receipts", () => {
  async function erasedTable() {
    const table = await chained(3)
    table.edit("rec-0002", { oldValue: null })
    return table
  }
  const withReceipt = async (table: MemoryAuditTable, mutate: (receipt: Record<string, unknown>) => unknown) => {
    const receipt = JSON.parse(await sealAuditErasure(ring, { id: "rec-0002", fields: ["oldValue"], at: 5 })) as Record<string, unknown>
    table.edit("rec-0002", { erased: typeof mutate(receipt) === "string" ? (mutate(receipt) as string) : JSON.stringify(receipt) })
    return (await verifyAuditChain(table, ring))
  }
  it("accepts a valid receipt and counts the erased record", async () => {
    const table = await erasedTable()
    expect(await withReceipt(table, () => undefined)).toMatchObject({ status: "verified", erased: 1 })
  })
  it.each([
    ["not JSON", () => "{nope"],
    ["fields not an array", (r: Record<string, unknown>) => { r.fields = "oldValue" }],
    ["at not a number", (r: Record<string, unknown>) => { r.at = "5" }],
    ["kid not a string", (r: Record<string, unknown>) => { r.kid = 1 }],
    ["mac not a string", (r: Record<string, unknown>) => { r.mac = null }],
    ["a field that is not erasable", (r: Record<string, unknown>) => { r.fields = ["action"] }],
    ["a field that is not a string", (r: Record<string, unknown>) => { r.fields = [1] }],
    ["a wrong mac", (r: Record<string, unknown>) => { r.mac = "0".repeat(64) }],
    ["another time", (r: Record<string, unknown>) => { r.at = 6 }],
    ["an unknown key id", (r: Record<string, unknown>) => { r.kid = "gone" }],
  ])("rejects a receipt with %s", async (_name, mutate) => {
    const result = await withReceipt(await erasedTable(), mutate as never)
    expect(result.status).toBe("tampered")
    expect(result.findings[0]).toMatchObject({ kind: "erasure-invalid", scope: "g", recordId: "rec-0002", seq: 2 })
  })
  it("rejects a receipt for a field that still holds content, and blanking more fields than the receipt names", async () => {
    const table = await chained(3)
    const keep = JSON.parse(await sealAuditErasure(ring, { id: "rec-0002", fields: ["oldValue"], at: 5 }))
    table.edit("rec-0002", { erased: JSON.stringify(keep) })
    expect((await verifyAuditChain(table, ring)).findings.map((finding) => finding.kind)).toContain("erasure-invalid")
    table.edit("rec-0002", { oldValue: null, newValue: null })
    expect((await verifyAuditChain(table, ring)).findings).toMatchInlineSnapshot(`
      [
        {
          "detail": "Record rec-0002 no longer matches its seal in: newValue.",
          "fields": [
            "newValue",
          ],
          "kind": "record-edited",
          "recordId": "rec-0002",
          "scope": "g",
          "seq": 2,
        },
      ]
    `)
  })
  it("a receipt for another record does not transfer", async () => {
    const table = await chained(3)
    table.edit("rec-0002", { oldValue: null, erased: await sealAuditErasure(ring, { id: "rec-0003", fields: ["oldValue"], at: 5 }) })
    expect((await verifyAuditChain(table, ring)).findings[0]).toMatchObject({ kind: "erasure-invalid" })
  })
})

describe("the chainer", () => {
  it("refuses to extend a chain whose newest link or prune marker fails, naming the scope and the sequence", async () => {
    const table = await chained(3)
    await table.insert(ring, record(8))
    table.edit("rec-0003", { newValue: { x: 1 } })
    await expect(chainAuditRecords(table, ring)).rejects.toThrow("Audit chain of scope g is not extended: its newest link (sequence 3) fails verification. Fix:")
    const forgedLink = await chained(3)
    await forgedLink.insert(ring, record(8))
    forgedLink.edit("rec-0003", { chainMac: "d".repeat(64) })
    await expect(chainAuditRecords(forgedLink, ring)).rejects.toThrow(/sequence 3/)
    const markerBad = await chained(3)
    await pruneAuditChain(markerBad, ring, { olderThanMs: 1, limit: 10 })
    await markerBad.insert(ring, record(8))
    markerBad.markerRows[0] = { ...markerBad.markerRows[0]!, mac: "0".repeat(64) }
    await expect(chainAuditRecords(markerBad, ring)).rejects.toThrow("its prune marker fails verification. Fix:")
  })
  it("never links a record that fails its own seal and keeps linking the rest", async () => {
    const table = await chained(2)
    await table.insert(ring, record(5)); await table.insert(ring, record(6))
    table.edit("rec-0005", { action: "delete" })
    expect(await chainAuditRecords(table, ring)).toEqual({ linked: 1, scopes: 1, conflicts: 0 })
    expect(table.rows.find((row) => row.id === "rec-0005")!.chainSeq).toBeNull()
    expect(table.rows.find((row) => row.id === "rec-0006")!.chainSeq).toBe(3)
    expect((await verifyAuditChain(table, ring)).findings.map((finding) => finding.kind)).toEqual(["forged-pending"])
  })
  it("retries a lost race, counts it, and gives up after its retries", async () => {
    const table = new MemoryAuditTable()
    for (let i = 1; i <= 3; i += 1) await table.insert(ring, record(i))
    let losses = 2
    const racing: AuditChainWriter = { ...table, pendingScopes: () => table.pendingScopes(), head: (s) => table.head(s), pendingOf: (s, l) => table.pendingOf(s, l), append: async (s, l) => (losses-- > 0 ? "conflict" : table.append(s, l)) }
    expect(await chainAuditRecords(racing, ring)).toEqual({ linked: 3, scopes: 1, conflicts: 2 })
    const always: AuditChainWriter = { pendingScopes: () => table.pendingScopes(), head: (s) => table.head(s), pendingOf: (s, l) => table.pendingOf(s, l), append: async () => "conflict" }
    const lost = new MemoryAuditTable(); await lost.insert(ring, record(1))
    let calls = 0
    const never: AuditChainWriter = { pendingScopes: () => lost.pendingScopes(), head: (s) => lost.head(s), pendingOf: (s, l) => lost.pendingOf(s, l), append: async () => { calls += 1; return "conflict" } }
    expect(await chainAuditRecords(never, ring, { conflictRetries: 2 })).toEqual({ linked: 0, scopes: 1, conflicts: 3 })
    expect(calls).toBe(3)
    expect(always).toBeDefined()
  })
  it("honours an aborted signal and its link limit across batches", async () => {
    const table = new MemoryAuditTable()
    for (let i = 1; i <= 5; i += 1) await table.insert(ring, record(i))
    const controller = new AbortController(); controller.abort()
    await expect(chainAuditRecords(table, ring, { signal: controller.signal })).rejects.toThrow()
    expect((await chainAuditRecords(table, ring, { batchSize: 2, limit: 3 })).linked).toBe(3)
    expect((await chainAuditRecords(table, ring, { batchSize: 2 })).linked).toBe(2)
  })
})

describe("checkpoints and the export format", () => {
  it("round-trips checkpoints and rejects each malformed field", async () => {
    const table = await chained(2)
    const [checkpoint] = await publishAuditCheckpoints(table, ring, { publish: async () => undefined }, () => 11)
    expect(checkpoint).toMatchObject({ scope: "g", seq: 2, at: 11, kid: "k1" })
    expect(await verifyAuditCheckpoint(ring, checkpoint!)).toBe(true)
    expect(await verifyAuditCheckpoint(ring, { ...checkpoint!, seq: 3 })).toBe(false)
    expect(await verifyAuditCheckpoint(ring, { ...checkpoint!, kid: "gone" })).toBe(false)
    const text = `${encodeAuditCheckpoint(checkpoint!)}\n\n${encodeAuditCheckpoint(checkpoint!)}\n`
    expect(decodeAuditCheckpoints(text)).toEqual([checkpoint, checkpoint])
    for (const field of ["scope", "seq", "mac", "at", "kid", "sig"] as const) {
      expect(() => decodeAuditCheckpoints(JSON.stringify({ ...checkpoint, [field]: field === "seq" || field === "at" ? 1.5 : 7 }))).toThrow()
      const { [field]: _omitted, ...rest } = checkpoint as AuditCheckpoint & Record<string, unknown>
      expect(() => decodeAuditCheckpoints(JSON.stringify(rest))).toThrow()
    }
    expect(() => decodeAuditCheckpoints(JSON.stringify({ ...checkpoint, mac: "xyz" }))).toThrow()
    expect(() => decodeAuditCheckpoints(JSON.stringify({ ...checkpoint, sig: "xyz" }))).toThrow()
    expect(await publishAuditCheckpoints(new MemoryAuditTable(), ring, { publish: async () => undefined })).toEqual([])
  })
  it("an export lists records, pending records and markers, with the counts in its trailer", async () => {
    const table = await chained(4)
    await pruneAuditChain(table, ring, { olderThanMs: 1, limit: 2 })
    await table.insert(ring, record(9))
    const lines: string[] = []
    for await (const line of exportAuditChain(table, ring, { now: () => 77, pageSize: 1 })) lines.push(line.trimEnd())
    const types = lines.map((line) => JSON.parse(line).body?.type ?? JSON.parse(line).type)
    expect(types).toEqual(["header", "marker", "record", "record", "pending", "trailer"])
    expect(JSON.parse(lines[0]!)).toMatchObject({ exportedAt: 77, lineKid: "k1" })
    const verified = await verifyAuditExport(lines.join("\n"), ring)
    expect(verified).toMatchObject({ status: "verified", pending: { count: 1 }, scopes: [{ prunedThroughSeq: 2, linked: 2 }] })
    const trailer = JSON.parse(lines.at(-1)!)
    expect(JSON.stringify(trailer)).toContain("\"records\":2")
    await expect(verifyAuditExport(lines.join("\n").replace("\"records\":2", "\"records\":3"), ring)).rejects.toThrow(/keyed hash/)
  })
})
