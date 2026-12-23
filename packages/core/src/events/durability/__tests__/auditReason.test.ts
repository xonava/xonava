import { describe, expect, it } from "vitest"
import { ConfigurationError, ValidationError } from "../../../domain/errors"
import { assertAuditReasonConfig, chainAuditRecords, createAuditSealer, resolveAuditReason, sealAuditErasure, verifyAuditChain } from "../../index"
import { KEY_ONE, MemoryAuditTable, keyringOf, record } from "./auditChainMemory"

const config = (value: unknown, reasonRequired = false) => ({ resolveReason: () => value as string, reasonRequired })

describe("audit reason", () => {
  it("trims, bounds and redacts", () => {
    expect(resolveAuditReason(config("  ok\n\tmore  "), {})).toBe("ok\n\tmore")
    expect(resolveAuditReason(config("x".repeat(1000)), {})).toHaveLength(1000)
    expect(resolveAuditReason(config("x"), {})).toBe("x")
    expect(resolveAuditReason(config("😀"), {})).toBe("😀")
    expect(resolveAuditReason(config("mail a@example.com"), {})).not.toContain("a@example.com")
    for (const none of [null, undefined]) expect(resolveAuditReason(config(none), {})).toBeUndefined()
    expect(resolveAuditReason(undefined, {})).toBeUndefined()
    expect(resolveAuditReason({}, {})).toBeUndefined()
    expect(resolveAuditReason({ resolveReason: ({ input }: { input: { why: string } }) => input.why }, { why: "w" })).toBe("w")
  })
  it("refuses invalid and missing required reasons without echoing them", () => {
    for (const bad of ["", "   ", "x".repeat(1001), "zq\u0000", "zq\u0007z", "zq\rz", "zq\u001bz", "zq\u007f.", "zq\u0085z", "zq\ud800", "\udc00zq", 5, {}]) {
      let error: unknown
      try { resolveAuditReason(config(bad), {}) } catch (caught) { error = caught }
      expect(error, JSON.stringify(bad)).toBeInstanceOf(ValidationError)
      expect((error as Error).message).not.toContain("zq")
    }
    for (const none of [null, undefined]) expect(() => resolveAuditReason(config(none, true), {})).toThrow(ValidationError)
    expect(() => resolveAuditReason(config("a"), {}, () => 4)).toThrow(ConfigurationError)
    expect(() => resolveAuditReason(config("a"), {}, () => "")).toThrow(ConfigurationError)
  })
  it("refuses a bad declaration", () => {
    for (const bad of [{ reasonRequired: true }, { resolveReason: 1 }, { reasonRequired: "yes" }]) expect(() => assertAuditReasonConfig(bad as never, "Op")).toThrow(ConfigurationError)
    expect(() => assertAuditReasonConfig({}, "Op")).not.toThrow()
    expect(() => assertAuditReasonConfig({ reasonRequired: false }, "Op")).not.toThrow()
    expect(() => assertAuditReasonConfig({ resolveReason: () => "a", reasonRequired: true }, "Op")).not.toThrow()
  })
})

describe("audit reason in the chain", () => {
  const keyring = keyringOf({ k1: KEY_ONE }, "k1")
  // Written by the 0.10 code with key "k".repeat(32) and salt bytes 1, 2, 3, 4, 5.
  it("seals a record without a reason byte for byte as 0.10 did", async () => {
    let n = 0
    const sealed = await createAuditSealer(keyringOf({ k1: "k".repeat(32) }, "k1"), { randomBytes: (length) => new Uint8Array(length).fill(++n) }).seal({ id: "a-1", occurredAt: new Date(1700000000000), tenantId: "t-1", action: "policy.change", resourceType: "policy", resourceId: "p-1", actor: { id: "u-1", kind: "user" } as never, oldValue: { a: 1 }, newValue: { a: 2 }, metadata: { m: "x" } })
    expect(sealed.seal).toBe("9cd3c581885bfe391731f2c3e0b3de13db41f7df04ece92d3a5a0e6de48ac3ef")
    expect(Object.keys(sealed.fieldDigests)).toEqual(["actorId", "resourceId", "oldValue", "newValue", "metadata"])
    expect(Object.values(sealed.fieldDigests).map((entry) => entry!.d.slice(0, 8))).toEqual(["031f5242", "73ac8144", "2fc7158f", "5d1d618c", "4419ae1e"])
  })
  it("reports any change of the reason, and accepts an erasure with a receipt", async () => {
    const table = new MemoryAuditTable()
    await table.insert(keyring, record(1)); await table.insert(keyring, record(2))
    const sealed = await createAuditSealer(keyring).seal({ ...record(3), reason: "why" })
    await table.insert(keyring, record(3))
    table.edit("rec-0003", { reason: "why", seal: sealed.seal, fieldDigests: sealed.fieldDigests })
    await chainAuditRecords(table, keyring)
    expect((await verifyAuditChain(table, keyring)).status).toBe("verified")
    const findings = async () => (await verifyAuditChain(table, keyring)).findings.map((f) => [f.recordId, f.fields])
    for (const reason of ["other", null, undefined]) {
      table.edit("rec-0003", { reason: reason as never })
      expect(await findings()).toEqual([["rec-0003", ["reason"]]])
    }
    table.edit("rec-0003", { reason: "why" })
    table.edit("rec-0001", { reason: "added" })
    expect(await findings()).toEqual([["rec-0001", ["reason"]]])
    table.edit("rec-0001", { reason: null })
    const digests = table.rows.find((row) => row.id === "rec-0003")!.fieldDigests!
    const { reason: dropped, ...rest } = digests
    table.edit("rec-0003", { reason: null, fieldDigests: rest })
    expect(await findings()).toEqual([["rec-0003", ["structure"]]])
    table.edit("rec-0001", { reason: "added", fieldDigests: { ...table.rows[0]!.fieldDigests!, reason: dropped! } })
    expect((await findings()).find(([id]) => id === "rec-0001")![1]).toEqual(["reason", "structure"])
    table.edit("rec-0001", { reason: null, fieldDigests: Object.fromEntries(Object.entries(table.rows[0]!.fieldDigests!).filter(([k]) => k !== "reason")) })
    table.edit("rec-0003", { reason: "[erased]", fieldDigests: digests })
    expect((await verifyAuditChain(table, keyring)).status).toBe("tampered")
    table.edit("rec-0003", { erased: await sealAuditErasure(keyring, { id: "rec-0003", fields: ["reason"], at: 1 }) })
    expect(await verifyAuditChain(table, keyring)).toMatchObject({ status: "verified", erased: 1 })
  })
})
