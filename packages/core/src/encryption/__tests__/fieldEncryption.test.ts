import { createDecipheriv, createHmac, hkdfSync } from "node:crypto"
import { describe, expect, it } from "vitest"
import { CancelledError, ConfigurationError, NotFoundError, PersistenceError, TimeoutError, UnavailableError } from "../../domain/errors"
import { canonicalJsonString } from "../../serialization/canonicalJson"
import { createFieldEncryption, type FieldContext } from "../fieldEncryption"
import type { FieldKeySource } from "../keys"
import { memoryKeys } from "./support"

const context: FieldContext = { entity: "doc", field: "secret", tenantId: "t1", recordId: "r1" }
const setup = () => {
  const keys = memoryKeys()
  return { keys, encryption: createFieldEncryption({ keys: keys.source }) }
}
const decoded = (segment: string) => Buffer.from(segment, "base64url")
const flip = (envelope: string, part: number) => {
  const parts = envelope.split(".")
  const bytes = decoded(parts[part]!)
  bytes[0]! ^= 1
  parts[part] = bytes.toString("base64url")
  return parts.join(".")
}

/** A decoder drops a leading U+FEFF unless told otherwise, which would change the stored text. */
it.each(["\uFEFFtext", "\uFEFF", "a\uFEFFb"])("gives back text with a byte order mark exactly: %j", async (text) => {
  const session = createFieldEncryption({ keys: memoryKeys(1).source }).session()
  const field = { entity: "e", field: "f", tenantId: "t1", recordId: "r1" }
  await expect(session.decrypt(field, await session.encrypt(field, text))).resolves.toBe(text)
  const document = { kind: "k", tenantId: "t1", id: "i" }
  await expect(session.openDocument(document, await session.sealDocument(document, text))).resolves.toBe(text)
})

describe("field envelope", () => {
  it("is the documented format, opened with another AES-GCM and HKDF implementation", async () => {
    const { keys, encryption } = setup()
    const envelope = await encryption.session().encrypt(context, "hello")
    const [prefix, keyId, nonce, sealed] = envelope.split(".")
    expect(prefix).toBe("xenc1")
    expect(decoded(keyId!).toString()).toBe("v1")
    expect(decoded(nonce!)).toHaveLength(12)
    const tenantKey = (await keys.source.keyById({ tenantId: "t1", purpose: "encryption" }, "v1")).material
    const info = ["xenc1.", "doc", "secret", "t1", "r1"]
    const recordKey = new Uint8Array(hkdfSync("sha256", tenantKey, new Uint8Array(0), canonicalJsonString(info), 32))
    const bytes = decoded(sealed!)
    const decipher = createDecipheriv("aes-256-gcm", recordKey, decoded(nonce!))
    decipher.setAAD(Buffer.from(canonicalJsonString([...info, "v1"])))
    decipher.setAuthTag(bytes.subarray(-16))
    expect(Buffer.concat([decipher.update(bytes.subarray(0, -16)), decipher.final()]).toString()).toBe("hello")
  })

  it("uses a fresh nonce for every value", async () => {
    const { encryption } = setup()
    const session = encryption.session()
    const nonces = await Promise.all(Array.from({ length: 200 }, async () => (await session.encrypt(context, "same")).split(".")[2]))
    expect(new Set(nonces).size).toBe(200)
  })

  it.each([
    ["entity", { entity: "other" }], ["field", { field: "other" }], ["tenant", { tenantId: "t2" }], ["no tenant", { tenantId: null }], ["record", { recordId: "r2" }],
  ])("does not open under another %s", async (_name, change) => {
    const { encryption } = setup()
    const session = encryption.session()
    const envelope = await session.encrypt(context, "hello")
    await expect(session.decrypt(context, envelope)).resolves.toBe("hello")
    await expect(session.decrypt({ ...context, ...change }, envelope)).rejects.toThrow(PersistenceError)
  })

  it("refuses a changed, truncated or malformed envelope, a wrong key and an unknown key id", async () => {
    const { keys, encryption } = setup()
    const session = encryption.session()
    const envelope = await session.encrypt(context, "hello")
    for (const changed of [flip(envelope, 2), flip(envelope, 3), `${envelope.slice(0, -4)}`]) await expect(session.decrypt(context, changed)).rejects.toThrow(/does not authenticate/)
    const [prefix, keyId, nonce, sealed] = envelope.split(".")
    for (const bad of [
      "hello", "", "xenc1.", `${prefix}.${keyId}.${nonce}`, `${envelope}.AA`, `${prefix}..${nonce}.${sealed}`, `${prefix}.${keyId}.AAAA.${sealed}`,
      `${prefix}.${keyId}.${nonce}.***`, `xdoc1.${keyId}.${nonce}.${sealed}`, 7 as unknown as string,
    ]) await expect(session.decrypt(context, bad)).rejects.toThrow(/not a valid envelope/)
    await expect(createFieldEncryption({ keys: memoryKeys(2).source }).session().decrypt(context, envelope)).rejects.toThrow(/does not authenticate/)
    const unknown = `${prefix}.${Buffer.from("v9").toString("base64url")}.${nonce}.${sealed}`
    await expect(session.decrypt(context, unknown)).rejects.toThrow(/unknown or has been destroyed/)
    // The key id is authenticated: a source that answers an old id with the same key still refuses it.
    const same: FieldKeySource = { currentKey: keys.source.currentKey, keyById: async (scope) => keys.source.keyById(scope, "v1") }
    await expect(createFieldEncryption({ keys: same }).session().decrypt(context, unknown)).rejects.toThrow(/does not authenticate/)
  })

  it("keeps old values readable after a rotation and writes with the new key", async () => {
    const { keys, encryption } = setup()
    const old = await encryption.session().encrypt(context, "old")
    keys.rotate("encryption/t1")
    const session = encryption.session()
    const next = await session.encrypt(context, "new")
    expect(decoded(next.split(".")[1]!).toString()).toBe("v2")
    await expect(session.decrypt(context, old)).resolves.toBe("old")
    await expect(session.isCurrent("t1", old)).resolves.toBe(false)
    await expect(session.isCurrent("t1", next)).resolves.toBe(true)
    await expect(session.isCurrent("t1", await session.sealDocument({ kind: "k", tenantId: "t1", id: "i" }, "d"))).resolves.toBe(true)
    keys.destroy("encryption/t1")
    await expect(encryption.session().decrypt(context, old)).rejects.toThrow(PersistenceError)
    await expect(encryption.session().encrypt(context, "x")).rejects.toThrow(/current encryption key/)
  })

  it("looks each key up once per session and asks for the newest only when told to", async () => {
    const { keys, encryption } = setup()
    const session = encryption.session()
    const envelopes = await Promise.all(Array.from({ length: 50 }, (_, index) => session.encrypt({ ...context, recordId: `r${index}` }, "x")))
    const reader = encryption.session()
    keys.lookups.length = 0
    await Promise.all(envelopes.map((envelope, index) => reader.decrypt({ ...context, recordId: `r${index}` }, envelope)))
    expect(keys.lookups).toEqual(["v1 encryption/t1"])
    keys.lookups.length = 0
    await encryption.session({ refresh: true }).encrypt(context, "x")
    await encryption.session().encrypt({ ...context, tenantId: null }, "x")
    expect(keys.lookups).toEqual(["current encryption/t1 refresh", "current encryption/-"])
  })

  it("refuses a key of another shape", async () => {
    const source = (key: unknown): FieldKeySource => ({ currentKey: async () => key as never, keyById: async () => key as never })
    for (const bad of [{ id: "a", material: new Uint8Array(16) }, { id: "", material: new Uint8Array(32) }, { id: 1, material: new Uint8Array(32) }, { id: "a", material: "text" }, undefined]) {
      await expect(createFieldEncryption({ keys: source(bad) }).session().encrypt(context, "x")).rejects.toThrow(ConfigurationError)
    }
  })

  it.each([new UnavailableError("down"), new TimeoutError("slow"), new CancelledError("stop"), new ConfigurationError("setup")])("passes on %o, which says nothing about the key", async (error) => {
    const failing = createFieldEncryption({ keys: { currentKey: async () => { throw error }, keyById: async () => { throw error } } })
    await expect(failing.session().encrypt(context, "x")).rejects.toBe(error)
  })

  it("needs a key source", () => {
    for (const bad of [undefined, {}, { keys: {} }, { keys: { currentKey: () => undefined } }]) expect(() => createFieldEncryption(bad as never)).toThrow(ConfigurationError)
  })
})

describe("documents, blind indexes and fingerprints", () => {
  it("binds a document to its kind, tenant and id", async () => {
    const { encryption } = setup()
    const session = encryption.session()
    const document = { kind: "idempotency", tenantId: "t1", id: "a" }
    const sealed = await session.sealDocument(document, "body")
    expect(sealed.startsWith("xdoc1.")).toBe(true)
    await expect(session.openDocument(document, sealed)).resolves.toBe("body")
    for (const change of [{ kind: "temporal" }, { tenantId: "t2" }, { id: "b" }]) await expect(session.openDocument({ ...document, ...change }, sealed)).rejects.toThrow(PersistenceError)
  })

  it("computes a keyed HMAC per tenant, entity and field with a key of its own", async () => {
    const { keys, encryption } = setup()
    const session = encryption.session()
    const scope = { entity: "doc", field: "secret", tenantId: "t1" }
    const index = await session.blindIndex(scope, "value")
    const key = (await keys.source.keyById({ tenantId: "t1", purpose: "index" }, "v1")).material
    expect(index).toBe(`xbi1.${Buffer.from("v1").toString("base64url")}.${createHmac("sha256", key).update(canonicalJsonString(["xbi1.", "doc", "secret", "t1", "value"])).digest("base64url")}`)
    expect(await session.blindIndex(scope, "value")).toBe(index)
    for (const other of [{ entity: "x" }, { field: "x" }, { tenantId: "t2" }]) expect(await session.blindIndex({ ...scope, ...other }, "value")).not.toBe(index)
    expect(await session.blindIndex(scope, "valuf")).not.toBe(index)
    await expect(session.isCurrent("t1", index)).resolves.toBe(true)
    await expect(session.isCurrent("t1", "xbi1.djE.a.b")).rejects.toThrow(PersistenceError)
    const print = await session.fingerprint("t1", "value")
    expect(print).toBe(createHmac("sha256", key).update(canonicalJsonString(["xfp1", "t1", "value"])).digest("hex"))
    expect(await session.fingerprint("t2", "value")).not.toBe(print)
    expect(keys.lookups.filter((entry) => entry.includes("encryption"))).toEqual([])
  })

  it("matches previous index keys during their rotation, and refuses it for a unique index", async () => {
    const { keys, encryption } = setup()
    const scope = { entity: "doc", field: "secret", tenantId: "t1" }
    const first = await encryption.session().blindIndex(scope, "value", { unique: true })
    keys.rotate("index/t1")
    keys.previous.push("v1", "v2")
    const session = encryption.session()
    const current = await session.blindIndex(scope, "value")
    expect(current).not.toBe(first)
    expect(await session.blindIndexCandidates(scope, "value")).toEqual([current, first])
    await expect(session.isCurrent("t1", first)).resolves.toBe(false)
    await expect(session.blindIndex(scope, "value", { unique: true })).rejects.toThrow(/cannot be rotated/)
    await expect(session.blindIndex(scope, "value", { unique: false })).resolves.toBe(current)
    keys.previous.push("v7")
    await expect(encryption.session().blindIndexCandidates(scope, "value")).rejects.toThrow(PersistenceError)
    await expect(createFieldEncryption({ keys: { currentKey: keys.source.currentKey, keyById: async () => { throw new NotFoundError("x") } } }).session().blindIndexCandidates(scope, "value")).resolves.toEqual([current])
  })

  it("leaves the material of a key source that keeps its keys untouched", async () => {
    const material = new Uint8Array(32).fill(7)
    const held = { id: "v1", material }
    const encryption = createFieldEncryption({ keys: { currentKey: async () => held, keyById: async () => held } })
    const context = { entity: "doc", field: "secret", tenantId: "t1", recordId: "a" }
    const envelope = await encryption.session().encrypt(context, "value")
    // A second session must use the same key, not one a first session overwrote with zeros.
    await expect(encryption.session().decrypt(context, envelope)).resolves.toBe("value")
    expect(material).toEqual(new Uint8Array(32).fill(7))
  })
})
