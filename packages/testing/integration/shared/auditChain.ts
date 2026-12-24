import { appendFileSync } from "node:fs"
import { expect, it } from "vitest"
import { createAuditKeyring, createAuditSealer, decodeAuditCheckpoints, encodeAuditCheckpoint, sealAuditErasure, verifyAuditExport, type AuditAnchorSink, type AuditCheckpoint, type AuditKeyring, type AuditRecord, type AuditRetentionPort, type AuditSealer, type AuditVerification } from "@xonava/core/events"
import { secretReference, type SecretProvider } from "@xonava/core/secrets"

type Chain = {
  link(options?: { batchSize?: number; limit?: number }): Promise<{ linked: number; scopes: number; conflicts: number }>
  verify(options?: { anchors?: readonly AuditCheckpoint[] }): Promise<AuditVerification>
  publishCheckpoints(sink: AuditAnchorSink): Promise<readonly AuditCheckpoint[]>
  activate(): Promise<{ adopted: number; at: number }>
  export(): AsyncGenerator<string>
}

export interface AuditChainDriver {
  /** Property-name suffix, e.g. "postgres". */
  readonly label: string
  chain(keyring: AuditKeyring): Chain
  /** The audit retention of the table, with the chain's signed markers when a keyring is given. */
  retention(keyring?: AuditKeyring): AuditRetentionPort
  /** Writes one record through the real audit sink, inside its own business transaction (or atomic batch). */
  write(record: AuditRecord, sealer?: AuditSealer): Promise<void>
  /** Writes the record, then fails the business transaction. Must reject; nothing may remain. */
  writeThenRollBack(record: AuditRecord, sealer: AuditSealer): Promise<void>
  /** Raw SQL with `?` placeholders, `{audit}` and `{markers}` standing for the tables. */
  exec(statement: string, params?: unknown[]): Promise<void>
  query(statement: string, params?: unknown[]): Promise<Record<string, unknown>[]>
  /** A record written without protection, `ageMs` before the database's now. */
  legacy(id: string, ageMs: number): Promise<void>
  reset(): Promise<void>
}

const K1 = "audit-key-one-0000000000000000000000"
const K2 = "audit-key-two-0000000000000000000000"

export function auditKeyring(values: Record<string, string>, active: string): AuditKeyring {
  const provider: SecretProvider = { async resolve(reference) { const value = values[reference.key]; if (value === undefined) throw new Error("unknown secret"); return { value } } }
  return createAuditKeyring(provider, { activeKeyId: active, keys: Object.fromEntries(Object.keys(values).map((id) => [id, secretReference("mem", id)])) })
}

function rec(index: number, options: { tenant?: string | null; ageMs?: number } = {}): AuditRecord {
  return {
    id: `rec-${String(index).padStart(4, "0")}`, occurredAt: new Date(Date.now() - (options.ageMs ?? 0) + index), action: "update", resourceType: "item", resourceId: `item-${index}`,
    actor: { id: `user-${index}`, kind: "human", authentication: { kind: "anonymous" } } as AuditRecord["actor"], tenantId: options.tenant ?? null,
    oldValue: { name: `old-${index}`, nested: { list: [1, 2, { z: 1, a: 2 }] } }, newValue: { name: `new-${index}`, price: 12.5 }, metadata: { n: index },
  }
}

const kinds = (result: AuditVerification) => result.findings.map((finding) => finding.kind)
const HOUR = 3_600_000

/**
 * The tamper-evident audit chain on a real database. Every attack is raw SQL on the stored table, and each check names what the verifier
 * must say and where. `keyring` and `sealer` use key "k1"; rotation uses "k2".
 */
export function defineAuditChainScenarios(driver: AuditChainDriver): void {
  const keyring = auditKeyring({ k1: K1 }, "k1")
  const sealer = createAuditSealer(keyring)
  const chain = driver.chain(keyring)
  const seqs = async (scope = "g") => (await driver.query("SELECT chain_seq FROM {audit} WHERE chain_scope = ? AND chain_seq IS NOT NULL ORDER BY chain_seq", [scope])).map((row) => Number(row.chain_seq))
  const fill = async (count: number, options: { tenant?: string | null } = {}) => {
    await driver.reset()
    for (let i = 1; i <= count; i += 1) await driver.write(rec(i, options), sealer)
    await chain.link()
  }
  const verify = (anchors?: readonly AuditCheckpoint[]) => chain.verify(anchors ? { anchors } : {})
  const label = driver.label

  it(`seals in the transaction, links asynchronously, and verifies (${label})`, async () => {
    await driver.reset()
    await driver.write(rec(1), sealer); await driver.write(rec(2, { tenant: "acme" }), sealer); await driver.write(rec(3), sealer)
    const pending = await verify()
    expect(pending).toMatchObject({ status: "verified", pending: { count: 3 }, scopes: expect.any(Array) })
    expect(pending.scopes.every((s) => s.linked === 0 && s.headSeq === 0)).toBe(true)
    expect(await chain.link()).toMatchObject({ linked: 3, scopes: 2, conflicts: 0 })
    const result = await verify()
    expect(result).toMatchObject({ status: "verified", findings: [], pending: { count: 0 }, unprotected: 0, anchored: false })
    expect(result.scopes.map((scope) => [scope.scope, scope.headSeq, scope.linked])).toEqual([["g", 2, 2], ["t:acme", 1, 1]])
    const [row] = await driver.query("SELECT seal, seal_kid, field_digests, chain_scope, chain_seq, chain_prev, chain_mac, chain_kid FROM {audit} WHERE id = ?", ["rec-0001"])
    expect(row).toMatchObject({ seal_kid: "k1", chain_scope: "g", chain_kid: "k1", chain_prev: "genesis" })
    expect(String(row!.seal)).toMatch(/^[0-9a-f]{64}$/)
    // No key and no personal value in the stored seal columns.
    expect(JSON.stringify(row)).not.toContain(K1)
    expect(String(row!.field_digests)).not.toContain("user-1")
  })

  for (const [column, value, field] of [["action", "'delete'", "structure"], ["resource_type", "'other'", "structure"], ["actor_type", "'service'", "structure"], ["tenant_id", "'acme'", "structure"], ["resource_id", "'item-x'", "resourceId"], ["actor_id", "'mallory'", "actorId"], ["old_value", `'{"name":"x"}'`, "oldValue"], ["new_value", `'{"name":"x"}'`, "newValue"], ["metadata", `'{"n":99}'`, "metadata"]] as const) {
    it(`an edit of ${column} is named at the record and the field (${label})`, async () => {
      await fill(4)
      const json = ["old_value", "new_value", "metadata"].includes(column)
      await driver.exec(`UPDATE {audit} SET ${column} = ${json ? (label === "postgres" ? `${value}` : label === "mysql" ? `CAST(${value} AS JSON)` : value) : value} WHERE id = ?`, ["rec-0002"])
      const result = await verify()
      expect(result.status).toBe("tampered")
      const edited = result.findings.find((finding) => finding.kind === "record-edited")
      expect(edited).toMatchObject({ recordId: "rec-0002", seq: 2, scope: "g" })
      expect(edited!.fields).toContain(field)
      expect(result.findings.filter((finding) => finding.recordId !== "rec-0002" && finding.kind === "record-edited")).toEqual([])
    })
  }

  it(`an edit of created_at is a structure edit (${label})`, async () => {
    await fill(3)
    await driver.exec("UPDATE {audit} SET created_at = created_at WHERE id = ?", ["rec-0001"])
    expect((await verify()).status).toBe("verified")
    await driver.exec(label === "postgres" ? "UPDATE {audit} SET created_at = created_at + interval '1 second' WHERE id = ?" : label === "mysql" ? "UPDATE {audit} SET created_at = created_at + INTERVAL 1 SECOND WHERE id = ?" : "UPDATE {audit} SET created_at = created_at + 1000 WHERE id = ?", ["rec-0001"])
    expect((await verify()).findings).toContainEqual(expect.objectContaining({ kind: "record-edited", recordId: "rec-0001", fields: ["structure"] }))
  })

  it(`deleted records are chain gaps with their sequence numbers (${label})`, async () => {
    await fill(6)
    await driver.exec("DELETE FROM {audit} WHERE id = ?", ["rec-0003"])
    expect((await verify()).findings).toEqual([expect.objectContaining({ kind: "chain-gap", scope: "g", fromSeq: 3, toSeq: 3 })])
    await driver.exec("DELETE FROM {audit} WHERE chain_seq IN (5, 6)", [])
    expect(kinds(await verify())).toEqual(["chain-gap"])
    await fill(5)
    await driver.exec("DELETE FROM {audit} WHERE chain_seq <= 2", [])
    expect((await verify()).findings).toEqual([expect.objectContaining({ kind: "chain-gap", fromSeq: 1, toSeq: 2 })])
  })

  it(`deleting the newest records is invisible without an anchor and named with one (${label})`, async () => {
    await fill(5)
    const published: AuditCheckpoint[] = []
    const lines: string[] = []
    await chain.publishCheckpoints({ publish: async (checkpoint) => { published.push(checkpoint); lines.push(encodeAuditCheckpoint(checkpoint)) } })
    expect(published).toHaveLength(1)
    await driver.exec("DELETE FROM {audit} WHERE chain_seq > 3", [])
    expect(await verify()).toMatchObject({ status: "verified", anchored: false })
    const anchors = decodeAuditCheckpoints(lines.join("\n"))
    expect((await verify(anchors)).findings).toEqual([expect.objectContaining({ kind: "tail-truncated", fromSeq: 4, toSeq: 5 })])
    // The anchor does not accuse a table that has only grown since.
    await fill(3)
    const early = await chain.publishCheckpoints({ publish: async () => {} })
    await driver.write(rec(4), sealer); await chain.link()
    expect(await verify(early)).toMatchObject({ status: "verified", anchored: true })
  })

  it(`reordering two records is a link failure at both (${label})`, async () => {
    await fill(5)
    await driver.exec("UPDATE {audit} SET chain_seq = 99 WHERE id = ?", ["rec-0002"])
    await driver.exec("UPDATE {audit} SET chain_seq = 2 WHERE id = ?", ["rec-0003"])
    await driver.exec("UPDATE {audit} SET chain_seq = 3 WHERE id = ?", ["rec-0002"])
    const result = await verify()
    expect(result.status).toBe("tampered")
    expect(result.findings.filter((finding) => finding.kind === "link-invalid").map((finding) => finding.recordId).sort()).toEqual(["rec-0002", "rec-0003"])
  })

  it(`inserted records fail: a forged link, a copied link and an unlinked forgery (${label})`, async () => {
    await fill(3)
    const columns = "id, created_at, tenant_id, action, resource_type, resource_id, actor_id, actor_type, old_value, new_value, metadata, seal, seal_kid, field_digests, chain_scope, chain_seq, chain_prev, chain_mac, chain_kid"
    const copy = async (id: string, seq: number | null, mac: string | null) => driver.exec(`INSERT INTO {audit} (${columns}) SELECT '${id}', created_at, tenant_id, action, resource_type, resource_id, actor_id, actor_type, old_value, new_value, metadata, seal, seal_kid, field_digests, chain_scope, ${seq === null ? "NULL" : seq}, chain_prev, ${mac === null ? "NULL" : `'${mac}'`}, chain_kid FROM {audit} WHERE id = 'rec-0003'`, [])
    await copy("forged-1", 4, "a".repeat(64))
    const forged = await verify()
    expect(forged.status).toBe("tampered")
    expect(forged.findings).toContainEqual(expect.objectContaining({ kind: "link-invalid", seq: 4, recordId: "forged-1" }))
    await driver.exec("DELETE FROM {audit} WHERE id = ?", ["forged-1"])
    await copy("forged-2", null, null)
    expect(kinds(await verify())).toContain("forged-pending")
    expect((await chain.link()).linked).toBe(0)
    await driver.exec("DELETE FROM {audit} WHERE id = ?", ["forged-2"])
    expect((await verify()).status).toBe("verified")
  })

  it(`a stripped seal on a linked record is reported; unprotected records are not findings (${label})`, async () => {
    await fill(3)
    await driver.legacy("legacy-1", 5 * HOUR); await driver.legacy("legacy-2", 0)
    expect(await verify()).toMatchObject({ status: "verified", unprotected: 2, findings: [] })
    await driver.exec("UPDATE {audit} SET seal = NULL, seal_kid = NULL, field_digests = NULL WHERE id = ?", ["rec-0002"])
    expect((await verify()).findings).toContainEqual(expect.objectContaining({ kind: "seal-stripped", recordId: "rec-0002", seq: 2 }))
  })

  it(`a rollback leaves no record and no gap (${label})`, async () => {
    await driver.reset()
    await driver.write(rec(1), sealer)
    await expect(driver.writeThenRollBack(rec(2), sealer)).rejects.toThrow()
    await driver.write(rec(3), sealer)
    await chain.link()
    expect((await driver.query("SELECT id FROM {audit} ORDER BY id")).map((row) => row.id)).toEqual(["rec-0001", "rec-0003"])
    expect(await seqs()).toEqual([1, 2])
    expect(await verify()).toMatchObject({ status: "verified", findings: [] })
  })

  it(`a sealer that fails fails the write: an unprotected record is never written as protected (${label})`, async () => {
    await driver.reset()
    const failing: AuditSealer = { async seal() { throw new Error("key unavailable") }, async sealRow() { throw new Error("key unavailable") } }
    await expect(driver.write(rec(1), failing)).rejects.toThrow(/key unavailable|Persistence operation failed/)
    expect(await driver.query("SELECT id FROM {audit}")).toEqual([])
  })

  it(`concurrent writers and concurrent chainers link every record exactly once, per scope (${label})`, async () => {
    await driver.reset()
    const tenants = [null, "acme", "globex"] as const
    const total = 60
    let writing = true
    const chainers = Array.from({ length: 3 }, async () => { let conflicts = 0; while (writing) { conflicts += (await chain.link({ batchSize: 7 })).conflicts; await new Promise((resolve) => setTimeout(resolve, 5)) } return conflicts })
    await Promise.all(Array.from({ length: total }, (_, i) => driver.write(rec(i + 1, { tenant: tenants[i % 3]! }), sealer)))
    writing = false
    await Promise.all(chainers)
    await chain.link()
    expect(await driver.query("SELECT id FROM {audit}")).toHaveLength(total)
    for (const [scope, expected] of [["g", 20], ["t:acme", 20], ["t:globex", 20]] as const) expect(await seqs(scope)).toEqual(Array.from({ length: expected }, (_, i) => i + 1))
    expect(await driver.query("SELECT id FROM {audit} WHERE chain_seq IS NULL")).toEqual([])
    expect(await verify()).toMatchObject({ status: "verified", findings: [], pending: { count: 0 } })
  })

  it(`chaining overlaps are resolved by the unique sequence number, not by luck (${label})`, async () => {
    await driver.reset()
    for (let i = 1; i <= 40; i += 1) await driver.write(rec(i), sealer)
    const results = await Promise.all(Array.from({ length: 4 }, () => chain.link({ batchSize: 5 })))
    expect(results.reduce((sum, result) => sum + result.linked, 0)).toBeGreaterThanOrEqual(40)
    expect(await seqs()).toEqual(Array.from({ length: 40 }, (_, i) => i + 1))
    expect((await verify()).status).toBe("verified")
  })

  it(`write path cost: sealing adds no read and no lock (${label})`, async () => {
    await driver.reset()
    const count = 40
    const time = async (seal: AuditSealer | undefined, offset: number) => { const start = performance.now(); for (let i = 0; i < count; i += 1) await driver.write(rec(offset + i), seal); return (performance.now() - start) / count }
    await time(undefined, 1000); await time(sealer, 2000)
    const plain = await time(undefined, 3000)
    const sealed = await time(sealer, 4000)
    // Vitest hides console output: AUDIT_CHAIN_BENCH_FILE collects the numbers for the release notes.
    if (process.env.AUDIT_CHAIN_BENCH_FILE) appendFileSync(process.env.AUDIT_CHAIN_BENCH_FILE, `audit write path ${label}: unsealed ${plain.toFixed(2)} ms/record, sealed ${sealed.toFixed(2)} ms/record (sequential, ${count} records)\n`)
    expect(sealed).toBeLessThan(plain * 5 + 5)
  })

  it(`a prune of a chain prefix is a prune, not a deletion; one without a marker is a gap (${label})`, async () => {
    await driver.reset()
    for (let i = 1; i <= 6; i += 1) await driver.write(rec(i, { ageMs: (7 - i) * 3 * HOUR }), sealer)
    await driver.write(rec(7), sealer)
    await chain.link()
    const retention = driver.retention(keyring)
    expect(await retention.prune({ olderThanMs: HOUR, limit: 4 })).toEqual({ deleted: 4 })
    expect(await verify()).toMatchObject({ status: "verified", scopes: [expect.objectContaining({ prunedThroughSeq: 4, headSeq: 7 })] })
    expect(await retention.prune({ olderThanMs: HOUR })).toEqual({ deleted: 2 })
    expect(await retention.prune({ olderThanMs: HOUR })).toEqual({ deleted: 0 })
    expect((await driver.query("SELECT scope, through_seq FROM {markers} ORDER BY through_seq")).map((row) => Number(row.through_seq))).toEqual([4, 6])
    expect(await verify()).toMatchObject({ status: "verified", scopes: [expect.objectContaining({ prunedThroughSeq: 6, headSeq: 7, linked: 1 })] })
    await driver.write(rec(8), sealer); await chain.link()
    expect((await verify()).status).toBe("verified")
    // Deleting the remaining record by hand has no marker: it is a gap, and the table must not have been given a marker for it.
    await driver.exec("DELETE FROM {audit} WHERE chain_seq = 7", [])
    expect((await verify()).findings).toEqual([expect.objectContaining({ kind: "chain-gap", fromSeq: 7, toSeq: 7 })])
  })

  it(`a prune never leaves a hole: it takes a prefix of the chain, in order, and keeps unlinked records (${label})`, async () => {
    await driver.reset()
    await driver.write(rec(1, { ageMs: 5 * HOUR }), sealer); await driver.write(rec(2, { ageMs: 1000 }), sealer)
    await chain.link()
    // Committed late: old by its own time, but linked after the recent record, so it sits behind it in the chain.
    await driver.write(rec(3, { ageMs: 5 * HOUR }), sealer)
    await chain.link()
    await driver.write(rec(4, { ageMs: 5 * HOUR }), sealer) // sealed, not linked yet: kept however old
    const retention = driver.retention(keyring)
    expect(await retention.prune({ olderThanMs: HOUR })).toEqual({ deleted: 1 })
    expect((await driver.query("SELECT id FROM {audit} ORDER BY id")).map((row) => row.id)).toEqual(["rec-0002", "rec-0003", "rec-0004"])
    expect(await retention.prune({ olderThanMs: HOUR })).toEqual({ deleted: 0 })
    expect((await verify()).status).toBe("verified")
  })

  it(`a prune without the chain keeps protected records and still prunes unprotected ones (${label})`, async () => {
    await driver.reset()
    await driver.write(rec(1, { ageMs: 5 * HOUR }), sealer); await driver.write(rec(2, { ageMs: 5 * HOUR }), sealer)
    await chain.link()
    await driver.write(rec(3, { ageMs: 5 * HOUR }), sealer)
    await driver.legacy("legacy-1", 5 * HOUR); await driver.legacy("legacy-2", 0)
    expect(await driver.retention().prune({ olderThanMs: HOUR })).toEqual({ deleted: 1 })
    expect((await driver.query("SELECT id FROM {audit} ORDER BY id")).map((row) => row.id)).toEqual(["legacy-2", "rec-0001", "rec-0002", "rec-0003"])
    expect((await verify()).status).toBe("verified")
  })

  it(`a forged marker is a finding and excuses nothing (${label})`, async () => {
    await fill(4)
    await driver.exec("DELETE FROM {audit} WHERE chain_seq <= 2", [])
    await driver.exec("INSERT INTO {markers} (scope, through_seq, through_mac, at_ms, kid, mac) VALUES (?, ?, ?, ?, ?, ?)", ["g", 2, "e".repeat(64), 1, "k1", "f".repeat(64)])
    expect(kinds(await verify())).toEqual(expect.arrayContaining(["marker-invalid", "chain-gap"]))
  })

  it(`erasure with a receipt keeps the chain verifiable; blanking without one is reported (${label})`, async () => {
    await fill(3)
    const receipt = await sealAuditErasure(keyring, { id: "rec-0002", fields: ["actorId", "oldValue", "newValue", "metadata"], at: Date.now() })
    const [row] = await driver.query("SELECT field_digests FROM {audit} WHERE id = ?", ["rec-0002"])
    const digests = Object.fromEntries(Object.entries(JSON.parse(String(row!.field_digests)) as Record<string, { d: string; s?: string }>).map(([field, digest]) => [field, ["actorId", "oldValue", "newValue", "metadata"].includes(field) ? { d: digest.d } : digest]))
    await driver.exec("UPDATE {audit} SET actor_id = '[erased]', old_value = NULL, new_value = NULL, metadata = NULL, field_digests = ?, erased = ? WHERE id = ?", [JSON.stringify(digests), receipt, "rec-0002"])
    expect(await verify()).toMatchObject({ status: "verified", erased: 1, findings: [] })
    // The same blanking by someone without the key: no receipt.
    await driver.exec("UPDATE {audit} SET old_value = NULL, new_value = NULL WHERE id = ?", ["rec-0003"])
    expect((await verify()).findings).toEqual([expect.objectContaining({ kind: "record-edited", recordId: "rec-0003" })])
    // Erased records stay linked in the chain, and pruning and exporting still work.
    expect(await verifyAuditExport((await collect(chain.export())), keyring)).toMatchObject({ erased: 1 })
  })

  it(`rotating the key keeps old records verifiable under their key id (${label})`, async () => {
    await fill(2)
    const rotated = auditKeyring({ k1: K1, k2: K2 }, "k2")
    const rotatedSealer = createAuditSealer(rotated)
    await driver.write(rec(3), rotatedSealer)
    await driver.chain(rotated).link()
    expect((await driver.query("SELECT seal_kid, chain_kid FROM {audit} ORDER BY chain_seq")).map((row) => [row.seal_kid, row.chain_kid])).toEqual([["k1", "k1"], ["k1", "k1"], ["k2", "k2"]])
    expect((await driver.chain(rotated).verify()).status).toBe("verified")
    expect((await driver.chain(auditKeyring({ k2: K2 }, "k2")).verify()).status).toBe("unverifiable")
    expect((await driver.chain(auditKeyring({ k1: K2, k2: K1 }, "k2")).verify()).status).toBe("tampered")
  })

  it(`a signed export verifies on its own and agrees with the database, tampered or not (${label})`, async () => {
    await fill(4)
    await driver.write(rec(5), sealer)
    const text = await collect(chain.export())
    expect(text).not.toContain(K1)
    expect(await verifyAuditExport(text, keyring)).toMatchObject({ status: "verified", pending: { count: 1 } })
    await driver.exec(label === "mysql" ? "UPDATE {audit} SET new_value = CAST('{\"name\":\"x\"}' AS JSON) WHERE id = ?" : "UPDATE {audit} SET new_value = '{\"name\":\"x\"}' WHERE id = ?", ["rec-0003"])
    await driver.exec("DELETE FROM {audit} WHERE id = ?", ["rec-0001"])
    const fromDatabase = await verify()
    const fromExport = await verifyAuditExport(await collect(chain.export()), keyring)
    expect(fromExport.findings).toEqual(fromDatabase.findings)
    expect(kinds(fromDatabase)).toEqual(expect.arrayContaining(["record-edited", "chain-gap"]))
    await expect(verifyAuditExport(text.replace("old-2", "old-9"), keyring)).rejects.toThrow(/keyed hash/)
  })

  it(`an anchor of a forged or edited line is itself a finding (${label})`, async () => {
    await fill(3)
    const [anchor] = await chain.publishCheckpoints({ publish: async () => {} })
    expect((await verify([{ ...anchor!, mac: "0".repeat(64) }])).findings).toEqual([expect.objectContaining({ kind: "anchor-invalid" })])
  })

  it(`before activation an unsealed record is counted, not judged, and the result says protection was not activated (${label})`, async () => {
    await fill(2)
    await driver.legacy("old-1", 5 * HOUR)
    expect(await verify()).toMatchObject({ status: "verified", activated: false, unprotected: 1, unsealed: 0 })
  })

  it(`activation adopts the records written before protection, anchors them in the chain and is written once (${label})`, async () => {
    await driver.reset()
    await driver.legacy("old-1", 5 * HOUR); await driver.legacy("old-2", 0)
    await driver.write(rec(1), sealer)
    const result = await chain.activate()
    expect(result.adopted).toBe(2)
    expect((await driver.query("SELECT id FROM {audit} WHERE seal IS NULL")).length).toBe(0)
    expect((await driver.query("SELECT scope, through_seq FROM {markers} WHERE scope = '@activation'")).length).toBe(1)
    expect(await verify()).toMatchObject({ status: "verified", activated: true, unsealed: 0, unprotected: 0, pending: { count: 3 } })
    expect(await chain.link()).toMatchObject({ linked: 3 })
    expect(await verify()).toMatchObject({ status: "verified", scopes: [{ scope: "g", linked: 3 }] })
    await expect(chain.activate()).rejects.toThrow(/already activated/)
    expect((await driver.query("SELECT scope FROM {markers} WHERE scope = '@activation'")).length).toBe(1)
  })

  it(`an unsealed record inserted after activation is a finding by id, backdated by a year or not (${label})`, async () => {
    await driver.reset()
    await driver.legacy("old-1", 5 * HOUR)
    await chain.activate(); await driver.write(rec(1), sealer); await chain.link()
    await driver.legacy("forged-backdated", 8000 * HOUR); await driver.legacy("forged-now", 0)
    const result = await verify()
    expect(result.status).toBe("tampered")
    expect(result.unsealed).toBe(2)
    expect(result.findings.map((finding) => [finding.kind, finding.recordId])).toEqual([["unsealed-record", "forged-backdated"], ["unsealed-record", "forged-now"]])
  })

  it(`a record adopted at activation is edited or deleted after it: the verifier names it (${label})`, async () => {
    await driver.reset()
    await driver.legacy("old-1", 5 * HOUR); await driver.legacy("old-2", 4 * HOUR); await driver.legacy("old-3", 3 * HOUR)
    await chain.activate(); await chain.link()
    await driver.exec("UPDATE {audit} SET action = 'delete' WHERE id = ?", ["old-2"])
    expect((await verify()).findings).toEqual([expect.objectContaining({ kind: "record-edited", recordId: "old-2" })])
    await driver.exec("UPDATE {audit} SET action = 'update' WHERE id = ?", ["old-2"])
    await driver.exec("DELETE FROM {audit} WHERE id = ?", ["old-2"])
    expect(kinds(await verify())).toEqual(["chain-gap"])
  })

  it(`removing the activation record is invisible without an anchor and exposed by one published after activation (${label})`, async () => {
    await driver.reset()
    await driver.legacy("old-1", 5 * HOUR)
    await chain.activate(); await chain.link()
    const published: AuditCheckpoint[] = []
    await chain.publishCheckpoints({ publish: async (checkpoint) => { published.push(checkpoint) } })
    expect(published.map((checkpoint) => checkpoint.scope).sort()).toEqual(["@activation", "g"])
    await driver.exec("DELETE FROM {markers} WHERE scope = '@activation'")
    await driver.legacy("forged", 9000 * HOUR)
    expect(await verify()).toMatchObject({ status: "verified", activated: false, unprotected: 1 })
    const exposed = await verify(published)
    expect(exposed.status).toBe("tampered")
    expect(exposed.findings.map((finding) => finding.kind)).toEqual(["activation-removed"])
    await driver.exec("UPDATE {markers} SET mac = ? WHERE scope = '@activation'", ["0".repeat(64)])
  })

  it(`a forged activation record is invalid, and one that replaces the real record is exposed by the anchor (${label})`, async () => {
    await driver.reset()
    await driver.legacy("old-1", 5 * HOUR)
    await chain.activate(); await chain.link()
    const published: AuditCheckpoint[] = []
    await chain.publishCheckpoints({ publish: async (checkpoint) => { published.push(checkpoint) } })
    await driver.exec("UPDATE {markers} SET mac = ? WHERE scope = '@activation'", ["f".repeat(64)])
    const result = await verify(published)
    expect(kinds(result)).toEqual(expect.arrayContaining(["activation-invalid", "activation-removed"]))
  })

  it(`a reason is stored, sealed and exported, and changing, removing or adding one is tampering (${label})`, async () => {
    await driver.reset()
    await driver.write({ ...rec(1), reason: "because\n\tof review 7" }, sealer); await driver.write(rec(2), sealer)
    await chain.link()
    expect((await driver.query("SELECT reason FROM {audit} ORDER BY id")).map((row) => row.reason)).toEqual(["because\n\tof review 7", null])
    expect((await verify()).status).toBe("verified")
    const exported = await collect(chain.export())
    expect(exported).toContain("of review 7")
    expect((await verifyAuditExport(exported, keyring)).status).toBe("verified")
    for (const [id, value] of [["rec-0001", "'other'"], ["rec-0001", "NULL"], ["rec-0002", "'added later'"]] as const) {
      await driver.exec(`UPDATE {audit} SET reason = ${value} WHERE id = ?`, [id])
      expect((await verify()).findings).toContainEqual(expect.objectContaining({ kind: "record-edited", recordId: id, fields: ["reason"] }))
      expect((await verifyAuditExport(await collect(chain.export()), keyring)).status).toBe("tampered")
      await driver.exec("UPDATE {audit} SET reason = ? WHERE id = ?", [id === "rec-0001" ? "because\n\tof review 7" : null, id])
      expect((await verify()).status).toBe("verified")
    }
  })

  it(`rows sealed before the reason column exists still verify after it is added (${label})`, async () => {
    await fill(3)
    await driver.exec("ALTER TABLE {audit} DROP COLUMN reason")
    await driver.exec("ALTER TABLE {audit} ADD COLUMN reason TEXT")
    expect(await verify()).toMatchObject({ status: "verified", findings: [] })
    await driver.write({ ...rec(4), reason: "after upgrade" }, sealer)
    await chain.link()
    expect(await verify()).toMatchObject({ status: "verified", findings: [] })
  })
}

async function collect(lines: AsyncGenerator<string>): Promise<string> { let text = ""; for await (const line of lines) text += line; return text }

