import { execFileSync } from "node:child_process"
import { chmod, mkdir, readdir, readFile, rename, rm, symlink, utimes, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { inspect } from "node:util"
import { CancelledError, ConfigurationError, TimeoutError, UnavailableError } from "@xonava/core/domain"
import { secretReference } from "@xonava/core/secrets"
import { describe, expect, it } from "vitest"
import { createCachingSecretProvider } from "../../cache"
import { createEncryptedFileSecretProvider, generateMasterKey, openEncryptedSecretsFile } from ".."
import { BOTH_KEYS, keyText, ONE_KEY, readContent, rejection, value, workspace } from "./support"

async function filled() {
  const space = await workspace()
  await generateMasterKey(space.keyFile)
  const masterKeys = { file: space.keyFile }
  const file = openEncryptedSecretsFile({ path: space.path, masterKeys })
  await file.set("token", "wf-token-1")
  return { ...space, file, masterKeys, provider: createEncryptedFileSecretProvider({ path: space.path, masterKeys }) }
}

describe.skipIf(process.platform === "win32")("file checks", () => {
  it.each(["path", "keyFile"] as const)("refuses a %s that group or others can reach", async (which) => {
    const space = await filled()
    for (const mode of [0o640, 0o604, 0o620, 0o602]) {
      await chmod(space[which], mode)
      const refused = await rejection(value(space.provider, "token"))
      expect(refused).toBeInstanceOf(ConfigurationError)
      expect(refused.message).toContain("chmod 600")
      await expect(space.file.set("token", "wf-token-2")).rejects.toBeInstanceOf(ConfigurationError)
    }
    await chmod(space[which], 0o400)
    expect(await value(space.provider, "token")).toBe("wf-token-1")
  })

  it.each(["path", "keyFile"] as const)("refuses a symbolic link, a directory, a pipe and an oversized %s", async (which) => {
    const space = await filled()
    const target = space[which]
    const real = `${target}.real`
    await rename(target, real)
    const cases: readonly [() => Promise<unknown> | void, string][] = [
      [() => symlink(real, target), "symbolic link"],
      [() => mkdir(target, { mode: 0o700 }), "not a regular file"],
      [() => { execFileSync("mkfifo", ["-m", "600", target]) }, "not a regular file"],
      [() => writeFile(target, Buffer.alloc(which === "path" ? 4 * 1024 * 1024 + 1 : 64 * 1024 + 1), { mode: 0o600 }), "larger than"],
    ]
    for (const [make, expected] of cases) {
      await make()
      const refused = await rejection(value(space.provider, "token"))
      expect(refused).toBeInstanceOf(ConfigurationError)
      expect(refused.message).toContain(expected)
      expect(refused.message).not.toContain(space.directory)
      await rm(target, { recursive: true })
    }
    await rename(real, target)
    expect(await value(space.provider, "token")).toBe("wf-token-1")
  })

  it("answers unavailable for a missing file and a missing key file", async () => {
    const space = await workspace()
    const provider = createEncryptedFileSecretProvider({ path: space.path, masterKeys: ONE_KEY })
    expect(await rejection(value(provider, "token"))).toBeInstanceOf(UnavailableError)
    await expect(openEncryptedSecretsFile({ path: space.path, masterKeys: ONE_KEY }).list()).rejects.toBeInstanceOf(UnavailableError)
    const noKeys = createEncryptedFileSecretProvider({ path: space.path, masterKeys: { file: space.keyFile } })
    expect((await rejection(value(noKeys, "token"))).message).toContain("master key file")
    const nowhere = openEncryptedSecretsFile({ path: join(space.directory, "no", "file"), masterKeys: ONE_KEY })
    await expect(nowhere.set("token", "wf-1")).rejects.toBeInstanceOf(UnavailableError)
  })
})

describe("reading a file that changes", () => {
  it("sees a new version, a replaced file and an edit of the same size", async () => {
    const { file, provider, path } = await filled()
    expect(await value(provider, "token")).toBe("wf-token-1")
    await file.set("token", "wf-token-2")
    expect(await value(provider, "token")).toBe("wf-token-2")
    const good = await readFile(path, "utf8")
    await writeFile(path, good.replace("\"counter\": 2", "\"counter\": 3"))
    await utimes(path, new Date(0), new Date(0))
    expect(await rejection(value(provider, "token"))).toBeInstanceOf(UnavailableError)
    await writeFile(path, good)
    expect(await value(provider, "token")).toBe("wf-token-2")
  })

  it("answers nothing from a bad reload, while a cache with staleIfUnavailableMs rides it out, as for a vault outage", async () => {
    const { provider, path } = await filled()
    let time = Date.now()
    const stale: string[] = []
    const cached = createCachingSecretProvider(provider, { ttlMs: 10, staleIfUnavailableMs: 1_000_000, now: () => time, onStale: (event) => stale.push(event.reference.key) })
    const off = createCachingSecretProvider(provider, { ttlMs: 10, now: () => time })
    for (const each of [cached, off]) expect(await value(each, "token")).toBe("wf-token-1")
    const good = await readFile(path, "utf8")
    await writeFile(path, "damaged")
    time += 20
    expect(await value(cached, "token")).toBe("wf-token-1")
    expect(stale).toEqual(["token"])
    for (const each of [off, provider]) expect(await rejection(value(each, "token"))).toBeInstanceOf(UnavailableError)
    expect(await rejection(value(cached, "other"))).toBeInstanceOf(UnavailableError)
    // A refusal is not an outage: the cached value is dropped, as for a vault's 403.
    await writeFile(path, good)
    await chmod(path, 0o644)
    if (process.platform !== "win32") {
      expect(await rejection(value(cached, "token"))).toBeInstanceOf(ConfigurationError)
      await writeFile(path, "damaged")
      await chmod(path, 0o600)
      expect(await rejection(value(cached, "token"))).toBeInstanceOf(UnavailableError)
    }
  })

  it("reads the key file again when it changes, so a running reader follows a master key rotation", async () => {
    const { provider, keyFile, path, masterKeys } = await filled()
    expect(await value(provider, "token")).toBe("wf-token-1")
    expect(await generateMasterKey(keyFile)).toEqual({ keyId: "k2", created: false })
    const writer = openEncryptedSecretsFile({ path, masterKeys })
    expect(await writer.rekey()).toEqual({ keyId: "k2", rekeyed: 1 })
    expect(await value(provider, "token")).toBe("wf-token-1")
    expect((await readContent(path)).macKeyId).toBe("k2")
    const keys = JSON.parse(await readFile(keyFile, "utf8")) as { active: string; keys: Record<string, string> }
    expect(keys.active).toBe("k2")
    expect(Object.keys(keys.keys)).toEqual(["k1", "k2"])
    expect(Buffer.from(keys.keys.k2!, "base64").length).toBe(32)
    expect(keys.keys.k2).not.toBe(keys.keys.k1)
  })

  it("serves every read while values and the master key are rotated", async () => {
    const { path } = await filled()
    const rekeyer = openEncryptedSecretsFile({ path: `${path}.2`, masterKeys: BOTH_KEYS })
    await openEncryptedSecretsFile({ path: `${path}.2`, masterKeys: ONE_KEY }).set("token", "wf-token-0")
    const readers = [createEncryptedFileSecretProvider({ path: `${path}.2`, masterKeys: BOTH_KEYS }), createEncryptedFileSecretProvider({ path: `${path}.2`, masterKeys: BOTH_KEYS })]
    let writing = true
    const reads = readers.map(async (reader) => {
      const seen: number[] = []
      do seen.push(Number(String(await value(reader, "token")).slice("wf-token-".length))); while (writing)
      return seen
    })
    for (let index = 1; index <= 15; index++) {
      await rekeyer.set("token", `wf-token-${index}`)
      if (index % 5 === 0) { await rekeyer.rekey(); await rekeyer.prune() }
    }
    writing = false
    for (const seen of await Promise.all(reads)) {
      // Never an error, and never older than what was already seen.
      expect(seen).toEqual([...seen].sort((left, right) => left - right))
    }
    expect(await value(readers[0]!, "token")).toBe("wf-token-15")
  // Many synced writes: slow on a loaded disk.
  }, 60_000)

  it("honours a signal and a deadline on a resolve", async () => {
    const { provider } = await filled()
    const controller = new AbortController()
    const pending = provider.resolve(secretReference("file", "token"), { signal: controller.signal })
    controller.abort()
    expect(await rejection(pending)).toBeInstanceOf(CancelledError)
    expect(await rejection(provider.resolve(secretReference("file", "token"), { deadline: Date.now() - 1 }))).toBeInstanceOf(TimeoutError)
  })
})

describe("what a secrets file discloses", () => {
  it("never shows a value or a key in the files, errors, JSON or inspection", async () => {
    const { path, keyFile, directory, file, provider } = await filled()
    await file.set("token", "wf-visible-marker")
    const key = (JSON.parse(await readFile(keyFile, "utf8")) as { keys: Record<string, string> }).keys.k1!
    const secret = await provider.resolve(secretReference("file", "token"))
    const inline = createEncryptedFileSecretProvider({ path, masterKeys: ONE_KEY })
    const shown = [
      await readFile(path, "utf8"), JSON.stringify(secret), inspect(secret, { depth: 12, showHidden: true }),
      ...[provider, inline, file, await file.list()].flatMap((subject) => [JSON.stringify(subject), inspect(subject, { depth: 12, showHidden: true })]),
      ...(await Promise.all([rejection(value(inline, "token")), rejection(value(provider, "absent"))])).flatMap((error) => [error.message, error.stack ?? "", inspect(error, { depth: 12 })]),
    ].join("\n")
    for (const hidden of ["wf-visible-marker", Buffer.from("wf-visible-marker").toString("base64"), key, keyText(1)]) expect(shown).not.toContain(hidden)
    // Names are visible by design.
    expect(shown).toContain("token")
    expect((await readdir(directory)).sort()).toEqual(["master.key", "secrets.json"])
  })
})
