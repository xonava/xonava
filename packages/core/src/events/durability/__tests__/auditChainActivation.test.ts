import { describe, expect, it } from "vitest"
import { AUDIT_ACTIVATION_SCOPE, activateAuditChain, chainAuditRecords, exportAuditChain, publishAuditCheckpoints, verifyAuditChain, verifyAuditExport } from "../auditChain"
import { KEY_ONE, MemoryAuditTable, keyringOf, record } from "./auditChainMemory"

const ring = keyringOf({ k1: KEY_ONE }, "k1")
const kinds = (result: { findings: readonly { kind: string }[] }) => result.findings.map((finding) => finding.kind)

async function legacyTable(count = 3) {
  const table = new MemoryAuditTable()
  for (let i = 1; i <= count; i += 1) table.insertLegacy(`old-${i}`)
  return table
}

describe("activation", () => {
  it("before activation, unsealed records are counted and never a finding, and the result says protection was not activated", async () => {
    const table = await legacyTable()
    expect(await verifyAuditChain(table, ring)).toMatchObject({ status: "verified", activated: false, unprotected: 3, unsealed: 0 })
  })

  it("adopts the records written before protection, seals them into the chain and signs the activation", async () => {
    const table = await legacyTable()
    expect(await activateAuditChain(table, ring, { now: () => 5, pageSize: 2 })).toEqual({ adopted: 3, at: 5 })
    expect(table.activationRow).toMatchObject({ scope: AUDIT_ACTIVATION_SCOPE, throughSeq: 0, at: 5, kid: "k1" })
    expect(await verifyAuditChain(table, ring)).toMatchObject({ status: "verified", activated: true, unsealed: 0, unprotected: 0, pending: { count: 3 } })
    expect(await chainAuditRecords(table, ring)).toMatchObject({ linked: 3 })
    expect(await verifyAuditChain(table, ring)).toMatchObject({ status: "verified", scopes: [{ linked: 3 }] })
  })

  it("an unsealed record inserted after activation is a finding, backdated or not", async () => {
    const table = await legacyTable()
    await activateAuditChain(table, ring)
    table.insertLegacy("forged-backdated")
    table.rows.push({ ...table.rows.at(-1)!, id: "forged-now", createdAtMs: Date.now() })
    const result = await verifyAuditChain(table, ring)
    expect(result.status).toBe("tampered")
    expect(result.unsealed).toBe(2)
    expect(result.findings).toEqual([
      expect.objectContaining({ kind: "unsealed-record", recordId: "forged-backdated", scope: "g" }),
      expect.objectContaining({ kind: "unsealed-record", recordId: "forged-now" }),
    ])
  })

  it("lists the first 100 unsealed records and counts them all, in bounded pages", async () => {
    const table = await legacyTable(0)
    await activateAuditChain(table, ring)
    for (let i = 0; i < 105; i += 1) table.insertLegacy(`x-${String(i).padStart(3, "0")}`)
    const result = await verifyAuditChain(table, ring, { pageSize: 7 })
    expect(result.unsealed).toBe(105)
    expect(result.findings).toHaveLength(100)
  })

  it("a legacy record edited or deleted after activation is detected, because adoption sealed and chained it", async () => {
    const edited = await legacyTable()
    await activateAuditChain(edited, ring); await chainAuditRecords(edited, ring)
    edited.edit("old-2", { action: "delete" })
    expect(kinds(await verifyAuditChain(edited, ring))).toEqual(["record-edited"])
    const deleted = await legacyTable()
    await activateAuditChain(deleted, ring); await chainAuditRecords(deleted, ring)
    deleted.rows = deleted.rows.filter((row) => row.id !== "old-2")
    expect(kinds(await verifyAuditChain(deleted, ring))).toEqual(["chain-gap"])
  })

  it("removing the activation record downgrades silently without an anchor, and is exposed by an anchor published after activation", async () => {
    const table = await legacyTable()
    await activateAuditChain(table, ring); await chainAuditRecords(table, ring)
    const anchors = [...await publishAuditCheckpoints(table, ring, { publish: async () => undefined }, () => 9)]
    expect(anchors.map((anchor) => anchor.scope).sort()).toEqual([AUDIT_ACTIVATION_SCOPE, "g"])
    const activation = table.activationRow
    table.activationRow = undefined
    table.insertLegacy("forged")
    expect(await verifyAuditChain(table, ring)).toMatchObject({ status: "verified", activated: false, unprotected: 1 })
    const exposed = await verifyAuditChain(table, ring, { anchors })
    expect(exposed.status).toBe("tampered")
    expect(exposed.anchored).toBe(true)
    expect(exposed.findings).toEqual([expect.objectContaining({ kind: "activation-removed", scope: AUDIT_ACTIVATION_SCOPE, detail: expect.stringContaining("removed") })])
    table.activationRow = { ...activation!, at: 99 }
    expect(kinds(await verifyAuditChain(table, ring, { anchors }))).toContain("activation-invalid")
    table.activationRow = { ...activation!, mac: "f".repeat(64) }
    expect(kinds(await verifyAuditChain(table, ring, { anchors }))).toEqual(expect.arrayContaining(["activation-invalid", "activation-removed"]))
    table.activationRow = activation
    table.rows = table.rows.filter((row) => row.id !== "forged")
    expect((await verifyAuditChain(table, ring, { anchors })).findings).toEqual([])
    expect(kinds(await verifyAuditChain(table, ring, { anchors: [{ ...anchors[0]!, sig: "0".repeat(64) }] }))).toEqual(["anchor-invalid"])
  })

  it("is written once and refuses bad options and no progress", async () => {
    const table = await legacyTable(1)
    await activateAuditChain(table, ring)
    await expect(activateAuditChain(table, ring)).rejects.toThrow(/already activated\. Fix:/)
    await expect(activateAuditChain(await legacyTable(), ring, { pageSize: 0 })).rejects.toThrow(/pageSize/)
    const stuck = await legacyTable(1)
    stuck.adopt = async () => 0
    await expect(activateAuditChain(stuck, ring)).rejects.toThrow(/no progress/)
  })

  it("travels in a signed export, so an export verifies the same findings", async () => {
    const table = await legacyTable()
    await activateAuditChain(table, ring); await chainAuditRecords(table, ring)
    table.insertLegacy("forged")
    await table.insert(ring, record(9))
    const lines: string[] = []
    for await (const line of exportAuditChain(table, ring, { pageSize: 1 })) lines.push(line)
    const text = lines.join("")
    expect(text).toContain("\"type\":\"activation\"")
    const fromExport = await verifyAuditExport(text, ring)
    expect(fromExport.findings).toEqual((await verifyAuditChain(table, ring)).findings)
    expect(fromExport).toMatchObject({ activated: true, unsealed: 1 })
    expect(await verifyAuditExport(text.replace("\"id\":\"forged\"", "\"id\":\"forgex\""), ring).catch((error: Error) => error.message)).toMatch(/keyed hash/)
  })
})
