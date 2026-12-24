import { stat } from "node:fs/promises"
import { ConfigurationError, NotFoundError, UnavailableError, ValidationError } from "@xonava/core/domain"
import { secretReference } from "@xonava/core/secrets"
import { describe, expect, it } from "vitest"
import { createEncryptedFileSecretProvider, openEncryptedSecretsFile } from ".."
import { parseDocument, serializeDocument } from "../format"
import { keyRing } from "../masterKeys"
import { BOTH_KEYS, keyText, ONE_KEY, readContent, rejection, value, workspace, writeContent, type FileContent } from "./support"

async function filled() {
  const space = await workspace()
  const file = openEncryptedSecretsFile({ path: space.path, masterKeys: ONE_KEY, now: () => 0 })
  await file.set("alpha", "wf-alpha-1")
  await file.set("alpha", "wf-alpha-2")
  await file.set("beta", "wf-beta-1")
  return { ...space, file, provider: createEncryptedFileSecretProvider({ path: space.path, masterKeys: ONE_KEY }) }
}

/** The text with one character replaced by another of the same class. */
const flip = (text: string, at: number): string => text.slice(0, at) + (text[at] === "A" ? "B" : "A") + text.slice(at + 1)

const TAMPERS: readonly [string, (content: FileContent) => void][] = [
  ["the name", (c) => { c.entries[0]!.name = "gamma" }],
  ["the version", (c) => { c.entries[0]!.version = 9 }],
  ["the date", (c) => { c.entries[0]!.createdAt = "1971-01-01T00:00:00.000Z" }],
  ["the type", (c) => { c.entries[0]!.type = "binary" }],
  ["the key id", (c) => { c.entries[0]!.sealed = c.entries[0]!.sealed.replace(/^xdoc1\.[^.]+/, `xdoc1.${Buffer.from("k9").toString("base64url")}`) }],
  ["the nonce", (c) => { const s = c.entries[0]!.sealed; c.entries[0]!.sealed = flip(s, s.indexOf(".", 6) + 1) }],
  ["the ciphertext", (c) => { const s = c.entries[0]!.sealed; c.entries[0]!.sealed = flip(s, s.lastIndexOf(".") + 1) }],
  ["the tag", (c) => { const s = c.entries[0]!.sealed; c.entries[0]!.sealed = flip(s, s.length - 3) }],
  ["the envelope prefix", (c) => { c.entries[0]!.sealed = c.entries[0]!.sealed.replace("xdoc1", "xenc1") }],
  ["swapped values", (c) => { const [a, b] = [c.entries[0]!.sealed, c.entries[2]!.sealed]; c.entries[0]!.sealed = b; c.entries[2]!.sealed = a }],
  ["reordered entries", (c) => { c.entries.reverse() }],
  ["a dropped entry", (c) => { c.entries.pop() }],
  ["a duplicated entry", (c) => { c.entries.push({ ...c.entries[0]! }) }],
  ["an added property", (c) => { Object.assign(c.entries[0]!, { note: "x" }) }],
  ["a missing property", (c) => { delete (c.entries[0] as { type?: string }).type }],
  ["an added header property", (c) => { Object.assign(c, { note: "x" }) }],
  ["the counter", (c) => { c.counter += 1 }],
  ["the authentication code", (c) => { c.mac = c.mac.replace(/^./, (first) => (first === "0" ? "1" : "0")) }],
]

describe("a changed secrets file", () => {
  it.each(TAMPERS)("answers nothing after a change of %s", async (_, tamper) => {
    const { path, provider, file } = await filled()
    const content = await readContent(path)
    tamper(content)
    await writeContent(path, content)
    // Every secret is refused, the untouched ones too.
    for (const name of ["alpha", "beta"]) expect(await rejection(provider.resolve(secretReference("file", name)))).toBeInstanceOf(UnavailableError)
    // And no write launders it.
    await expect(file.set("delta", "wf-d")).rejects.toBeInstanceOf(UnavailableError)
    await expect(file.rekey()).rejects.toBeInstanceOf(UnavailableError)
    await expect(file.list()).rejects.toBeInstanceOf(UnavailableError)
    expect(await readContent(path)).toEqual(JSON.parse(JSON.stringify(content)))
  })

  it.each([["truncated", (text: string) => text.slice(0, -20)], ["empty", () => ""], ["another JSON", () => "[]"], ["null", () => "null"], ["another format", () => "{\"format\":\"other\"}"]] as const)("refuses a %s file", async (_, change) => {
    const { path, provider } = await filled()
    await writeContent(path, change(JSON.stringify(await readContent(path))))
    expect(await rejection(value(provider, "alpha"))).toBeInstanceOf(UnavailableError)
  })

  it("binds each value to its name, version, type, date and key, even for one who can write the authentication code", async () => {
    const { path, provider } = await filled()
    const ring = keyRing(ONE_KEY)
    const original = await parseDocument(ring, JSON.stringify(await readContent(path)))
    const [a1, a2, b1] = original.entries
    const moved = [
      [{ ...a1!, sealed: b1!.sealed }, "alpha", "1"],
      [{ ...a2!, sealed: a1!.sealed }, "alpha", "2"],
      [{ ...a1!, name: "gamma" }, "gamma", "1"],
      [{ ...a1!, version: 7 }, "alpha", "7"],
      [{ ...a1!, type: "binary" as const }, "alpha", "1"],
      [{ ...a1!, createdAt: "1971-01-01T00:00:00.000Z" }, "alpha", "1"],
    ] as const
    for (const [entry, name, version] of moved) {
      await writeContent(path, await serializeDocument(ring, { counter: 9, entries: [entry] }))
      const refused = await rejection(value(provider, name, version))
      expect(refused).toBeInstanceOf(UnavailableError)
      expect(refused.message).not.toContain("wf-")
    }
    // The key id is bound too: the same key under another id does not open the value.
    const twins = { active: "k1", keys: { k1: keyText(1), k9: keyText(1) } }
    const renamed = { ...a1!, sealed: a1!.sealed.replace(/^xdoc1\.[^.]+/, `xdoc1.${Buffer.from("k9").toString("base64url")}`) }
    await writeContent(path, await serializeDocument(keyRing(twins), { counter: 9, entries: [renamed] }))
    expect(await rejection(value(createEncryptedFileSecretProvider({ path, masterKeys: twins }), "alpha"))).toBeInstanceOf(UnavailableError)
  })

  it("refuses a name and version that appear twice, and a format version it does not know", async () => {
    const { path, provider } = await filled()
    const ring = keyRing(ONE_KEY)
    const document = await parseDocument(ring, JSON.stringify(await readContent(path)))
    await writeContent(path, await serializeDocument(ring, { counter: 9, entries: [document.entries[0]!, document.entries[0]!] }))
    expect((await rejection(value(provider, "alpha"))).message).toContain("twice")
    await writeContent(path, { format: "xonava-secrets", version: 2 })
    const refused = await rejection(value(provider, "alpha"))
    expect(refused).toBeInstanceOf(ConfigurationError)
    expect(refused.message).toContain("upgrade")
  })

  it("refuses a file whose key was not given, and one sealed under another key of the same id", async () => {
    const { path } = await filled()
    const without = createEncryptedFileSecretProvider({ path, masterKeys: { active: "k2", keys: { k2: keyText(2) } } })
    expect(await rejection(value(without, "alpha"))).toBeInstanceOf(ConfigurationError)
    const wrong = createEncryptedFileSecretProvider({ path, masterKeys: { active: "k1", keys: { k1: keyText(9) } } })
    expect(await rejection(value(wrong, "alpha"))).toBeInstanceOf(UnavailableError)
  })

  it("says so when an entry names a key that was not given, although the file authenticates", async () => {
    const { path, file } = await filled()
    await openEncryptedSecretsFile({ path, masterKeys: BOTH_KEYS }).set("gamma", "wf-gamma")
    const onlyNew = createEncryptedFileSecretProvider({ path, masterKeys: { active: "k2", keys: { k2: keyText(2) } } })
    expect(await value(onlyNew, "gamma")).toBe("wf-gamma")
    expect(await rejection(value(onlyNew, "alpha"))).toBeInstanceOf(ConfigurationError)
    // The old writer does not have k2, so it cannot verify what the new one wrote, and writes nothing.
    await expect(file.set("delta", "wf-d")).rejects.toBeInstanceOf(ConfigurationError)
  })
})

describe("writing a secrets file", () => {
  it("keeps versions, numbers them upwards, and keeps the bytes of a value", async () => {
    const { path, file, provider } = await filled()
    expect((await readContent(path)).counter).toBe(3)
    expect(await file.set("alpha", "\uFEFFwf-bom-ünicode")).toEqual({ name: "alpha", version: "3", keyId: "k1" })
    expect(await value(provider, "alpha")).toBe("\uFEFFwf-bom-ünicode")
    expect(await value(provider, "alpha", "1")).toBe("wf-alpha-1")
    expect((await stat(path)).mode & 0o777).toBe(0o600)
    expect(await file.list()).toEqual([
      { name: "alpha", version: "1", createdAt: "1970-01-01T00:00:00.000Z", keyId: "k1", type: "text" },
      { name: "alpha", version: "2", createdAt: "1970-01-01T00:00:00.000Z", keyId: "k1", type: "text" },
      { name: "beta", version: "1", createdAt: "1970-01-01T00:00:00.000Z", keyId: "k1", type: "text" },
      { name: "alpha", version: "3", createdAt: "1970-01-01T00:00:00.000Z", keyId: "k1", type: "text" },
    ])
    const sealed = (await readContent(path)).entries.map((entry) => entry.sealed.split(".")[2])
    expect(new Set(sealed).size).toBe(sealed.length)
  })

  it("prunes old versions, never the newest, and never reuses a number", async () => {
    const { path, file, provider } = await filled()
    await file.set("alpha", "wf-alpha-3")
    expect(await file.prune({ keep: 2, dryRun: true })).toEqual({ removed: [{ name: "alpha", version: "1" }] })
    expect((await file.list()).length).toBe(4)
    expect(await file.prune({ name: "beta" })).toEqual({ removed: [] })
    expect((await readContent(path)).counter).toBe(4)
    expect(await file.prune()).toEqual({ removed: [{ name: "alpha", version: "1" }, { name: "alpha", version: "2" }] })
    expect(await value(provider, "alpha")).toBe("wf-alpha-3")
    expect(await value(provider, "beta")).toBe("wf-beta-1")
    expect(await rejection(value(provider, "alpha", "1"))).toBeInstanceOf(NotFoundError)
    expect((await file.set("alpha", "wf-alpha-4")).version).toBe("4")
    await expect(file.prune({ name: "absent" })).rejects.toBeInstanceOf(NotFoundError)
    await expect(file.prune({ keep: 0 })).rejects.toBeInstanceOf(ValidationError)
    await expect(file.prune({ name: "../x y" })).rejects.toBeInstanceOf(ValidationError)
  })

  it("rekeys every version in one write, and the old key is then not needed", async () => {
    const { path } = await filled()
    const both = openEncryptedSecretsFile({ path, masterKeys: BOTH_KEYS })
    expect(await both.rekey()).toEqual({ keyId: "k2", rekeyed: 3 })
    expect(await both.rekey()).toEqual({ keyId: "k2", rekeyed: 0 })
    const content = await readContent(path)
    expect(content.macKeyId).toBe("k2")
    expect((await both.list()).map((entry) => entry.keyId)).toEqual(["k2", "k2", "k2"])
    const onlyNew = createEncryptedFileSecretProvider({ path, masterKeys: { active: "k2", keys: { k2: keyText(2) } } })
    expect(await value(onlyNew, "alpha", "1")).toBe("wf-alpha-1")
    expect(await value(onlyNew, "alpha")).toBe("wf-alpha-2")
  })

  it("leaves the file unchanged when one value cannot be re-encrypted", async () => {
    const { path } = await filled()
    await openEncryptedSecretsFile({ path, masterKeys: BOTH_KEYS }).set("gamma", "wf-gamma")
    const before = await readContent(path)
    await expect(openEncryptedSecretsFile({ path, masterKeys: { active: "k2", keys: { k2: keyText(2) } } }).rekey()).rejects.toBeInstanceOf(ConfigurationError)
    expect(await readContent(path)).toEqual(before)
  })

  it.each([["", "v"], [".hidden", "v"], ["/root", "v"], ["a b", "v"], ["a".repeat(201), "v"], ["name", ""], ["name", "\uD800"], ["name", "x".repeat(65_537)], ["name", 5 as unknown as string]])("refuses the name %j with such a value", async (name, secret) => {
    const { path } = await workspace()
    const refused = await rejection(openEncryptedSecretsFile({ path, masterKeys: ONE_KEY }).set(name, secret))
    expect(refused).toBeInstanceOf(ValidationError)
    await expect(stat(path)).rejects.toThrow("ENOENT")
  })

  it("refuses to grow past the size limit, and leaves what was there", async () => {
    const { path } = await workspace()
    const file = openEncryptedSecretsFile({ path, masterKeys: ONE_KEY })
    let refused: unknown
    for (let index = 0; index < 60 && refused === undefined; index++) await file.set("big", "x".repeat(65_536)).catch((error: unknown) => { refused = error })
    expect(refused).toBeInstanceOf(ConfigurationError)
    expect((await stat(path)).size).toBeLessThanOrEqual(4 * 1024 * 1024)
    expect((await file.list()).length).toBeGreaterThan(30)
  // Many synced writes: slow on a loaded disk.
  }, 60_000)

  it("refuses options and references of the wrong form", async () => {
    const { path, provider } = await filled()
    for (const options of [undefined, {}, { path: "" }] as const) {
      expect(() => openEncryptedSecretsFile(options as never)).toThrow(ConfigurationError)
      expect(() => createEncryptedFileSecretProvider(options as never)).toThrow(ConfigurationError)
    }
    for (const masterKeys of [undefined, "", "  ", {}, { file: "" }, { active: "k1", keys: {} }, { active: "k1", keys: { k1: "c2hvcnQ=" } }, { active: "k1", keys: { k1: 5 } }, { active: "k1", keys: { "bad id": keyText(1), k1: keyText(1) } }, { ...ONE_KEY, format: "x" }, { ...ONE_KEY, version: 2 }, "{not json", "null"]) {
      expect(() => createEncryptedFileSecretProvider({ path, masterKeys: masterKeys as never })).toThrow(ConfigurationError)
    }
    expect(await value(createEncryptedFileSecretProvider({ path, masterKeys: JSON.stringify(ONE_KEY) }), "beta")).toBe("wf-beta-1")
    for (const reference of [secretReference("file", "a b"), secretReference("file", "beta", "0"), secretReference("file", "beta", "x")]) {
      expect(await rejection(provider.resolve(reference))).toBeInstanceOf(ValidationError)
    }
    const named = createEncryptedFileSecretProvider({ path, masterKeys: ONE_KEY, name: "local" })
    expect((await named.resolve(secretReference("local", "beta"))).value).toBe("wf-beta-1")
  })
})
