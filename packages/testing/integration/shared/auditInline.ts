import { expect, it } from "vitest"
import { createAuditSealer, type AuditChainResult, type AuditRecord, type AuditSealer, type AuditVerification } from "@xonava/core/events"
import { auditKeyring } from "./auditChain.js"

/** What a dialect provides to the in-transaction linking scenarios (docs/spec/audit-chain.md, "Linking in the transaction"). */
export interface AuditInlineDriver {
  readonly label: string
  /** Writes the records in one transaction or batch through the real provider and sink; `link` asks for linking with the write. */
  write(records: readonly AuditRecord[]): Promise<void>
  /** As `write`, then fails the transaction. Must reject; nothing may remain. */
  writeThenFail(records: readonly AuditRecord[]): Promise<void>
  link(): Promise<AuditChainResult>
  verify(): Promise<AuditVerification>
  exec(statement: string, params?: unknown[]): Promise<void>
  query(statement: string, params?: unknown[]): Promise<Record<string, unknown>[]>
  reset(): Promise<void>
}

export const inlineKeyring = auditKeyring({ k1: "audit-key-one-0000000000000000000000" }, "k1")
export const inlineSealer: AuditSealer = createAuditSealer(inlineKeyring)

export function inlineRecord(id: string, tenantId: string | null, linked = true, ageMs = 0): AuditRecord {
  return {
    id, occurredAt: new Date(Date.now() - ageMs), action: "update", resourceType: "item", resourceId: `item-${id}`,
    actor: { id: `user-${id}`, kind: "human", authentication: { kind: "anonymous" } } as AuditRecord["actor"], tenantId,
    oldValue: { name: `old-${id}` }, newValue: { name: `new-${id}` }, ...(linked ? { link: "transaction" as const } : {}),
  }
}

export function defineAuditInlineScenarios(driver: AuditInlineDriver): void {
  const label = driver.label
  const kinds = (result: AuditVerification) => result.findings.map((finding) => finding.kind)
  const chainOf = async (scope = "t:acme") => (await driver.query("SELECT id, chain_seq FROM {audit} WHERE chain_scope = ? AND chain_seq IS NOT NULL ORDER BY chain_seq", [scope])).map((row) => [String(row.id), Number(row.chain_seq)])
  const fill = async (count: number) => {
    await driver.reset()
    for (let index = 1; index <= count; index += 1) await driver.write([inlineRecord(`r${index}`, "acme")])
  }

  it(`links with the write: nothing is pending and the chainer finds nothing (${label})`, async () => {
    await fill(3)
    await driver.write([inlineRecord("g1", null)])
    const result = await driver.verify()
    expect(result).toMatchObject({ status: "verified", findings: [], pending: { count: 0 } })
    expect(await chainOf()).toEqual([["r1", 1], ["r2", 2], ["r3", 3]])
    expect(await chainOf("g")).toEqual([["g1", 1]])
    expect(await driver.link()).toMatchObject({ linked: 0 })
  })

  it(`mixes with deferred records: an older unlinked record is chained after a newer linked one, and the chain verifies (${label})`, async () => {
    await driver.reset()
    await driver.write([inlineRecord("old", "acme", false, 60_000)])
    await driver.write([inlineRecord("new", "acme")])
    await driver.write([inlineRecord("later", "acme", false)])
    expect((await driver.verify()).pending.count).toBe(2)
    expect(await driver.link()).toMatchObject({ linked: 2 })
    await driver.write([inlineRecord("last", "acme")])
    expect(await chainOf()).toEqual([["new", 1], ["old", 2], ["later", 3], ["last", 4]])
    expect(await driver.verify()).toMatchObject({ status: "verified", findings: [] })
  })

  it(`keeps several records of one transaction in order, over two chains, and leaves nothing behind when it fails (${label})`, async () => {
    await driver.reset()
    await driver.write([inlineRecord("b1", "beta", true, 30), inlineRecord("a1", "acme", true, 20), inlineRecord("b2", "beta", true, 10), inlineRecord("d1", "acme", false)])
    await expect(driver.writeThenFail([inlineRecord("x1", "acme")])).rejects.toThrow()
    await driver.write([inlineRecord("a2", "acme")])
    expect(await chainOf("t:beta")).toEqual([["b1", 1], ["b2", 2]])
    expect(await chainOf()).toEqual([["a1", 1], ["a2", 2]])
    await driver.link()
    expect(await driver.verify()).toMatchObject({ status: "verified", findings: [] })
  })

  const attacks: readonly [string, (name: string) => Promise<void>, readonly string[]][] = [
    ["an edit", () => driver.exec("UPDATE {audit} SET resource_type = 'other' WHERE id = 'r2'"), ["record-edited"]],
    ["a delete in the middle", () => driver.exec("DELETE FROM {audit} WHERE id = 'r2'"), ["chain-gap"]],
    ["a reorder", async () => {
      await driver.exec("UPDATE {audit} SET chain_seq = 99 WHERE id = 'r2'")
      await driver.exec("UPDATE {audit} SET chain_seq = 2 WHERE id = 'r3'")
      await driver.exec("UPDATE {audit} SET chain_seq = 3 WHERE id = 'r2'")
    }, ["link-invalid", "link-invalid"]],
    ["a stripped seal", () => driver.exec("UPDATE {audit} SET seal = NULL WHERE id = 'r2'"), ["seal-stripped"]],
    ["a seal copied to another row", async () => {
      const [row] = await driver.query("SELECT seal, field_digests FROM {audit} WHERE id = 'r1'")
      await driver.exec("UPDATE {audit} SET seal = ?, field_digests = ? WHERE id = 'r2'", [row!.seal, typeof row!.field_digests === "string" ? row!.field_digests : JSON.stringify(row!.field_digests)])
    }, ["record-edited", "link-invalid"]],
    ["a record moved to another tenant", () => driver.exec("UPDATE {audit} SET tenant_id = 'beta' WHERE id = 'r2'"), ["record-edited"]],
    ["an old record replayed under a new id", () => driver.exec("INSERT INTO {audit} (id, created_at, tenant_id, action, resource_type, resource_id, actor_id, actor_type, old_value, new_value, seal, seal_kid, field_digests, chain_scope) SELECT 'copy', created_at, tenant_id, action, resource_type, resource_id, actor_id, actor_type, old_value, new_value, seal, seal_kid, field_digests, chain_scope FROM {audit} WHERE id = 'r1'"), ["forged-pending"]],
  ]
  for (const [name, attack, expected] of attacks) {
    it(`reports ${name} of records linked with their write (${label})`, async () => {
      await fill(3)
      await attack(name)
      const result = await driver.verify()
      expect(result.status).toBe("tampered")
      for (const kind of expected) expect(kinds(result)).toContain(kind)
    })
  }

  it(`refuses to extend a chain whose head was altered, so the write fails (${label})`, async () => {
    await fill(2)
    await driver.exec("UPDATE {audit} SET resource_type = 'other' WHERE id = 'r2'")
    await expect(driver.write([inlineRecord("r3", "acme")])).rejects.toThrow()
    expect((await driver.query("SELECT id FROM {audit} WHERE id = 'r3'"))).toEqual([])
  })

  it(`16 writers on one chain beside deferred writers and the chainer lose no record and collide in no business write (${label})`, async () => {
    await driver.reset()
    let writing = true
    const chaining = (async () => { while (writing) await driver.link() })()
    try {
      await Promise.all(Array.from({ length: 16 }, async (_, writer) => {
        for (let index = 0; index < 4; index += 1) await driver.write([inlineRecord(`w${writer}-${index}`, "acme", writer % 4 !== 3)])
      }))
    } finally {
      writing = false
      await chaining
    }
    await driver.link()
    const chain = await chainOf()
    expect(chain.map(([, seq]) => seq)).toEqual(Array.from({ length: 64 }, (_, index) => index + 1))
    expect(await driver.verify()).toMatchObject({ status: "verified", findings: [], pending: { count: 0 } })
  }, 120_000)

  it(`writers that touch two chains in opposite order do not deadlock (${label})`, async () => {
    await driver.reset()
    await Promise.all(Array.from({ length: 8 }, async (_, writer) => {
      for (let index = 0; index < 4; index += 1) {
        const pair = [inlineRecord(`p${writer}-${index}-a`, "acme"), inlineRecord(`p${writer}-${index}-b`, "beta")]
        await driver.write(writer % 2 === 0 ? pair : [pair[1]!, pair[0]!])
      }
    }))
    expect((await chainOf()).length).toBe(32)
    expect((await chainOf("t:beta")).length).toBe(32)
    expect(await driver.verify()).toMatchObject({ status: "verified", findings: [] })
  }, 120_000)
}
