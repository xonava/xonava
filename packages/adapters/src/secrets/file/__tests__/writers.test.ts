import { spawn } from "node:child_process"
import { unlinkSync, writeFileSync } from "node:fs"
import { readdir, readFile, writeFile } from "node:fs/promises"
import { hostname } from "node:os"
import { join, resolve } from "node:path"
import { CancelledError, ConfigurationError, ConflictError } from "@xonava/core/domain"
import { build } from "esbuild"
import { beforeAll, describe, expect, it } from "vitest"
import { createEncryptedFileSecretProvider, openEncryptedSecretsFile } from ".."
import { createEncryptedSecretsFile } from "../secretsFile"
import { BOTH_KEYS, ONE_KEY, readContent, rejection, value, workspace } from "./support"

let child = ""
beforeAll(async () => {
  // The writer is bundled from source, so the child runs what is tested here.
  const core = resolve(import.meta.dirname, "../../../../../core/src")
  const bundled = await build({
    entryPoints: [join(import.meta.dirname, "crashChild.ts")], bundle: true, platform: "node", format: "esm", write: false,
    alias: { "@xonava/core/domain": join(core, "domain/index.ts"), "@xonava/core/encryption": join(core, "encryption/index.ts"), "@xonava/core/resilience": join(core, "resilience/index.ts"), "@xonava/core/secrets": join(core, "secrets/index.ts") },
  })
  child = bundled.outputFiles[0]!.text
}, 60_000)

/** Runs the child from standard input, so nothing is left on disk. */
function run(args: readonly string[]): Promise<{ readonly code: number | null; readonly signal: string | null; readonly output: string }> {
  const process_ = spawn(process.execPath, ["--input-type=module", "-", ...args], { stdio: ["pipe", "pipe", "pipe"] })
  let output = ""
  for (const stream of [process_.stdout, process_.stderr]) stream.on("data", (chunk: Buffer) => { output += chunk.toString() })
  process_.stdin.end(child)
  return new Promise((done) => process_.on("close", (code, signal) => done({ code, signal, output })))
}

const BEFORE_RENAME = ["locked", "temp-created", "temp-partial", "temp-written", "temp-synced"]
const AFTER_RENAME = ["renamed", "directory-synced"]

describe("a writer that is killed", () => {
  it.each(["set", "rekey"] as const)("leaves the old or the new file at every step of %s, and the next writer continues", async (operation) => {
    for (const step of [...BEFORE_RENAME, ...AFTER_RENAME]) {
      const { path, directory } = await workspace()
      await openEncryptedSecretsFile({ path, masterKeys: ONE_KEY }).set("token", "wf-old")
      const done = await run([path, JSON.stringify(BOTH_KEYS), operation, step, "token", "wf-new"])
      expect(done, step).toEqual({ code: null, signal: "SIGKILL", output: "" })
      const written = AFTER_RENAME.includes(step)
      const provider = createEncryptedFileSecretProvider({ path, masterKeys: BOTH_KEYS })
      expect(await value(provider, "token"), step).toBe(written && operation === "set" ? "wf-new" : "wf-old")
      expect((await readContent(path)).macKeyId, step).toBe(written ? "k2" : "k1")
      // The dead writer's lock is taken over and its unfinished file removed.
      await openEncryptedSecretsFile({ path, masterKeys: BOTH_KEYS }).set("after", "wf-after")
      expect(await value(provider, "after")).toBe("wf-after")
      expect((await readdir(directory)).filter((name) => name !== "secrets.json" && !/\.lock\.[0-9a-f]{24}$/.test(name)), step).toEqual([])
    }
  }, 60_000)

  it("loses no write when processes write at once", async () => {
    const { path } = await workspace()
    const names = Array.from({ length: 8 }, (_, index) => `name-${index}`)
    const results = await Promise.all(names.map((name) => run([path, JSON.stringify(ONE_KEY), "set", "none", name, "wf-1"])))
    expect(results.map((result) => [result.code, result.output])).toEqual(names.map(() => [0, ""]))
    expect((await openEncryptedSecretsFile({ path, masterKeys: ONE_KEY }).list()).map((entry) => entry.name).sort()).toEqual(names)
    expect((await readContent(path)).counter).toBe(8)
  }, 60_000)
})

describe("the writer lock", () => {
  const file = (path: string, lockTimeoutMs = 60) => openEncryptedSecretsFile({ path, masterKeys: ONE_KEY, lockTimeoutMs })

  it("orders writers of one process", async () => {
    const { path } = await workspace()
    const writer = file(path, 30_000)
    const versions = await Promise.all(Array.from({ length: 12 }, () => writer.set("token", "wf-1")))
    expect(versions.map((written) => Number(written.version)).sort((a, b) => a - b)).toEqual(Array.from({ length: 12 }, (_, index) => index + 1))
  })

  it.each([
    ["a live process", JSON.stringify({ pid: process.pid, host: hostname(), id: "other" })],
    ["a process of another host", JSON.stringify({ pid: 999_999_999, host: `${hostname()}-other`, id: "other" })],
    ["nobody it can name", "not a lock"],
    ["no valid process id", JSON.stringify({ pid: -1, host: hostname(), id: "other" })],
  ])("is not taken from %s", async (_, content) => {
    const { path } = await workspace()
    await writeFile(`${path}.lock`, content)
    expect(await rejection(file(path).set("token", "wf-1"))).toBeInstanceOf(ConflictError)
    expect(await readFile(`${path}.lock`, "utf8")).toBe(content)
    await expect(readFile(path)).rejects.toThrow("ENOENT")
  })

  it("is taken from a dead process, unless its removal was itself interrupted", async () => {
    const { path } = await workspace()
    const dead = JSON.stringify({ pid: 999_999_999, host: hostname(), id: "dead" })
    await writeFile(`${path}.lock`, dead)
    expect((await file(path, 5_000).set("token", "wf-1")).version).toBe("1")
    await writeFile(`${path}.lock`, dead)
    await writeFile(`${path}.lock.break`, dead)
    const refused = await rejection(file(path).set("token", "wf-2"))
    expect(refused).toBeInstanceOf(ConfigurationError)
    expect(refused.message).toContain(".lock.break")
    // A remover that is still alive is waited for.
    await writeFile(`${path}.lock.break`, JSON.stringify({ pid: process.pid, host: hostname(), id: "busy" }))
    expect(await rejection(file(path).set("token", "wf-2"))).toBeInstanceOf(ConflictError)
  })

  it("stops waiting when cancelled", async () => {
    const { path } = await workspace()
    await writeFile(`${path}.lock`, "held")
    const controller = new AbortController()
    setTimeout(() => controller.abort(), 20)
    expect(await rejection(file(path, 30_000).set("token", "wf-1", { signal: controller.signal }))).toBeInstanceOf(CancelledError)
  })

  it("writes nothing when the lock was removed under it", async () => {
    const { path, directory } = await workspace()
    await file(path).set("token", "wf-1")
    const removed = createEncryptedSecretsFile({ path, masterKeys: ONE_KEY, onStep: (step) => { if (step === "temp-synced") unlinkSync(`${path}.lock`) } })
    expect(await rejection(removed.set("token", "wf-2"))).toBeInstanceOf(ConflictError)
    expect((await readContent(path)).counter).toBe(1)
    expect(await readdir(directory)).toEqual(["secrets.json"])
  })

  it("writes nothing when the lock became another writer's, and leaves that lock", async () => {
    const { path } = await workspace()
    await file(path).set("token", "wf-1")
    const other = JSON.stringify({ pid: process.pid, host: hostname(), id: "another" })
    const replaced = createEncryptedSecretsFile({ path, masterKeys: ONE_KEY, onStep: (step) => { if (step === "temp-synced") writeFileSync(`${path}.lock`, other) } })
    expect(await rejection(replaced.set("token", "wf-2"))).toBeInstanceOf(ConflictError)
    expect((await readContent(path)).counter).toBe(1)
    expect(await readFile(`${path}.lock`, "utf8")).toBe(other)
  })
})
