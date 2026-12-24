import { describe, expect, it } from "vitest"
import { AUDIT_CHAIN_GENESIS, assertAuditChainHead, buildAuditChainLinks, chainAuditRecords, computeAuditLink, linkAuditSeals, type AuditChainWriter } from "../../index"
import { KEY_ONE, MemoryAuditTable, keyringOf, record } from "./auditChainMemory"

const keyring = keyringOf({ k1: KEY_ONE }, "k1")

async function table(count: number) {
  const memory = new MemoryAuditTable()
  for (let index = 1; index <= count; index += 1) await memory.insert(keyring, record(index))
  return memory
}

describe("the link formula shared by the chainer and in-transaction writers", () => {
  it("continues from the given head, or starts at genesis", async () => {
    const seals = [{ id: "a", seal: "s1" }, { id: "b", seal: "s2" }]
    const fresh = await linkAuditSeals(keyring, "g", undefined, seals)
    const first = computeAuditLink((await keyring.key("k1"))!, "k1", { scope: "g", seq: 1, id: "a", seal: "s1", prev: AUDIT_CHAIN_GENESIS })
    expect(fresh).toMatchObject([{ id: "a", seq: 1, prev: AUDIT_CHAIN_GENESIS, mac: first, kid: "k1" }, { id: "b", seq: 2, prev: first }])
    expect(await linkAuditSeals(keyring, "g", { seq: 7, mac: "m" }, seals)).toMatchObject([{ seq: 8, prev: "m" }, { seq: 9 }])
  })

  it("leaves out a record without a seal or with a seal that does not match it", async () => {
    const memory = await table(3)
    memory.edit("rec-0002", { resourceType: "other" })
    memory.insertLegacy("legacy")
    const links = await buildAuditChainLinks(keyring, "g", undefined, memory.rows)
    expect(links.map((link) => [link.id, link.seq])).toEqual([["rec-0001", 1], ["rec-0003", 2]])
  })

  it("refuses a head that does not verify", async () => {
    const memory = await table(2)
    await chainAuditRecords(memory, keyring)
    await expect(assertAuditChainHead(keyring, "g", await memory.head("g"))).resolves.toBeUndefined()
    await expect(assertAuditChainHead(keyring, "g", undefined)).resolves.toBeUndefined()
    memory.edit("rec-0002", { chainMac: "0".repeat(64) })
    await expect(assertAuditChainHead(keyring, "g", await memory.head("g"))).rejects.toThrow(/is not extended: its newest link \(sequence 2\)/)
    await expect(assertAuditChainHead(keyring, "g", { seq: 2, mac: "m", marker: { scope: "g", throughSeq: 2, throughMac: "m", at: 1, kid: "k1", mac: "forged" } })).rejects.toThrow(/prune marker/)
  })

  it("the chainer runs every step through the writer's exclusive section", async () => {
    const memory = await table(5)
    const steps: string[] = []
    const exclusive: NonNullable<AuditChainWriter["exclusive"]> = async (scope, step) => { steps.push(scope); return step(memory) }
    const writer: AuditChainWriter = { pendingScopes: () => memory.pendingScopes(), head: () => { throw new Error("read outside the section") }, pendingOf: () => { throw new Error("read outside the section") }, append: () => { throw new Error("written outside the section") }, exclusive }
    expect(await chainAuditRecords(writer, keyring, { batchSize: 2 })).toMatchObject({ linked: 5, conflicts: 0 })
    expect(steps).toEqual(["g", "g", "g", "g"])
    expect(memory.at(5).id).toBe("rec-0005")
  })
})
