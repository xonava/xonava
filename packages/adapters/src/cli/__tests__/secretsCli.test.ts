import { spawn } from "node:child_process"
import { EventEmitter } from "node:events"
import { existsSync } from "node:fs"
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { CancelledError, ValidationError } from "@xonava/core/domain"
import { secretReference } from "@xonava/core/secrets"
import { afterEach, beforeEach, describe, expect, it } from "vitest"
import { createEncryptedFileSecretProvider } from "../../secrets/file"
import { main, type CliProcess } from "../main"
import { readSecretInput, type SecretInputStream } from "../secretInput"

const MARKER = "wf-typed-marker"
let directory = ""
let env: Record<string, string> = {}
beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), "wf-secrets-cli-"))
  env = { XONAVA_SECRETS_FILE: join(directory, "secrets.json"), XONAVA_MASTER_KEY_FILE: join(directory, "master.key") }
})
afterEach(() => rm(directory, { recursive: true, force: true }))

/** A standard input that delivers its chunks once it is read from. */
function input(chunks: readonly (string | Uint8Array)[], terminal = false) {
  const events = new EventEmitter()
  const raw: boolean[] = []
  const stream: SecretInputStream = {
    isTTY: terminal,
    setRawMode: (mode) => raw.push(mode),
    on: (event, listener) => events.on(event, listener),
    off: (event, listener) => events.off(event, listener),
    resume: () => queueMicrotask(() => {
      for (const chunk of chunks) events.emit("data", Buffer.from(chunk))
      if (!terminal) events.emit("end")
    }),
    pause: () => undefined,
  }
  return { stream, events, raw }
}

async function cli(argv: readonly string[], stdin: SecretInputStream = input([]).stream, environment: Record<string, string> = env) {
  let stdout = ""
  let stderr = ""
  const proc: CliProcess = {
    argv: ["node", "xonava", ...argv], env: environment, stdin,
    stdout: { write: (text) => { stdout += text } }, stderr: { write: (text) => { stderr += text } },
    on: () => undefined, exit: () => { throw new Error("exit") },
  }
  const code = await main(proc, () => { throw new Error("secrets commands load no config") })
  return { code, stdout, stderr, json: () => JSON.parse(stdout) as { ok: boolean; action: string; result: Record<string, unknown>; error: { code: string; message: string } } }
}

const read = async (name: string, version?: string): Promise<string | Uint8Array> =>
  (await createEncryptedFileSecretProvider({ path: env.XONAVA_SECRETS_FILE!, masterKeys: { file: env.XONAVA_MASTER_KEY_FILE! } }).resolve(secretReference("file", name, version))).value

describe("xonava secrets", () => {
  it("creates keys, sets, lists, prunes and rekeys without ever printing a value or a key", async () => {
    const outputs: string[] = []
    const ok = async (argv: readonly string[], stdin?: SecretInputStream) => {
      const done = await cli(argv, stdin)
      expect([done.code, done.stderr]).toEqual([0, ""])
      outputs.push(done.stdout)
      return done
    }
    expect((await ok(["secrets", "generate-key"])).stdout).toContain("Created the key file with master key k1")
    expect((await ok(["secrets", "set", "api/token"], input([`${MARKER}-1\n`]).stream)).stdout).toBe("Set api/token version 1 (key k1).\n")
    expect((await ok(["secrets", "set", "api/token", "--json"], input([MARKER, "-2\r\n"]).stream)).json()).toEqual({ ok: true, action: "secrets.set", exitCode: 0, result: { name: "api/token", version: "2", keyId: "k1" } })
    expect(await read("api/token")).toBe(`${MARKER}-2`)
    // Only one line end is removed; a binary value keeps every byte.
    await ok(["secrets", "set", "lines"], input(["a\nb\n\n"]).stream)
    expect(await read("lines")).toBe("a\nb\n")
    await ok(["secrets", "set", "bytes", "--binary"], input([Uint8Array.of(0, 255, 10)]).stream)
    expect(Array.from(await read("bytes") as Uint8Array)).toEqual([0, 255, 10])

    const listed = await ok(["secrets", "list"])
    expect(listed.stdout).toMatch(/^api\/token {2}version 1 {2}\d{4}-[^ ]+ {2}key k1 {2}text\n/)
    expect(listed.stdout.split("\n")).toHaveLength(5)
    expect((await ok(["secrets", "list", "--json"])).json().result.secrets).toHaveLength(4)

    expect((await ok(["secrets", "prune", "--dry-run"])).stdout).toBe("Would delete 1 old version.\napi/token  version 1\n")
    expect(await read("api/token", "1")).toBe(`${MARKER}-1`)
    expect((await ok(["secrets", "prune", "api/token", "--keep", "2", "--yes"])).stdout).toBe("Deleted 0 old versions.\n")
    expect((await ok(["secrets", "prune", "--yes", "--json"])).json().result).toEqual({ dryRun: false, removed: [{ name: "api/token", version: "1" }] })

    expect((await ok(["secrets", "generate-key"])).stdout).toContain("Added master key k2")
    expect((await ok(["secrets", "rekey"])).stdout).toBe("Sealed every version under key k2 (3 re-encrypted).\n")
    expect(await read("api/token")).toBe(`${MARKER}-2`)

    const keys = Object.values((JSON.parse(await readFile(env.XONAVA_MASTER_KEY_FILE!, "utf8")) as { keys: Record<string, string> }).keys)
    for (const hidden of [MARKER, Buffer.from(MARKER).toString("base64"), ...keys]) expect(outputs.join("")).not.toContain(hidden)
  })

  it("takes the files from flags, and the keys from XONAVA_MASTER_KEYS", async () => {
    const file = join(directory, "other.json")
    const keys = JSON.stringify({ active: "k1", keys: { k1: Buffer.alloc(32, 1).toString("base64") } })
    expect((await cli(["secrets", "set", "a", "--file", file], input(["wf-1"]).stream, { XONAVA_MASTER_KEYS: keys })).code).toBe(0)
    expect((await cli(["secrets", "list", "--file", file], undefined, { XONAVA_MASTER_KEYS: keys })).stdout).toContain("a  version 1")
    const keyFile = join(directory, "flag.key")
    expect((await cli(["secrets", "generate-key", "--key-file", keyFile], undefined, {})).code).toBe(0)
    expect((await cli(["secrets", "set", "b", "--file", join(directory, "b.json"), "--key-file", keyFile], input(["wf-1"]).stream, {})).code).toBe(0)
  })

  it("says so when the file is empty of secrets", async () => {
    await cli(["secrets", "generate-key"])
    await cli(["secrets", "set", "a"], input(["wf-1"]).stream)
    const content = await readFile(env.XONAVA_SECRETS_FILE!, "utf8")
    expect(content).toContain("\"a\"")
    expect((await cli(["secrets", "prune", "--yes"])).code).toBe(0)
  })

  it.each([
    [["secrets", "set", "name", MARKER], "rotate it"],
    [["secrets", "set"], "one name"],
    [["secrets", "set", "name", `--value=${MARKER}`], "unknown option"],
    [["secrets", "set", "name", `-${MARKER}`], "unknown option"],
    [["secrets", MARKER], "set, list, prune, rekey or generate-key"],
    [["secrets", "list", MARKER], "too many"],
    [["secrets", "prune", "a", MARKER, "--yes"], "too many"],
    [["secrets", "list", "--binary"], "does not apply"],
    [["secrets", "prune"], "--yes"],
    [["secrets", "prune", "--yes", "--dry-run"], "both"],
    [["secrets", "prune", "--yes", "--keep", "0"], "positive"],
    [["secrets", "list", "--timeout", "5"], "duration"],
    [["--json", "secrets", "list"], "comes first"],
  ])("refuses %j without repeating what was typed", async (argv, expected) => {
    const done = await cli(argv)
    expect(done.code).toBe(2)
    expect(done.stdout + done.stderr).toContain(expected)
    expect(done.stdout + done.stderr).not.toContain(MARKER)
    expect(existsSync(env.XONAVA_SECRETS_FILE!)).toBe(false)
  })

  it("asks for what was not named", async () => {
    for (const [argv, environment, expected] of [
      [["secrets", "list"], {}, "XONAVA_SECRETS_FILE"],
      [["secrets", "list", "--file", "x"], {}, "XONAVA_MASTER_KEYS"],
      [["secrets", "generate-key"], {}, "XONAVA_MASTER_KEY_FILE"],
    ] as const) {
      const done = await cli(argv, undefined, environment)
      expect([done.code, done.stderr.includes(expected)]).toEqual([2, true])
    }
    for (const argv of [["secrets"], ["secrets", "--help"], ["secrets", "set", "-h"]]) expect((await cli(argv)).stdout).toContain("Usage: xonava secrets")
    expect((await cli(["--help"])).stdout).toContain("secrets <command>")
  })

  it("maps failures to the exit codes, and reports them as JSON", async () => {
    await cli(["secrets", "generate-key"])
    await cli(["secrets", "set", "a"], input(["wf-1"]).stream)
    expect((await cli(["secrets", "prune", "absent", "--yes"])).code).toBe(4)
    expect((await cli(["secrets", "set", "bad name"], input([MARKER]).stream)).code).toBe(2)
    expect((await cli(["secrets", "set", "a"], input([""]).stream)).code).toBe(2)
    const notText = await cli(["secrets", "set", "a", "--json"], input([Uint8Array.of(0xff, 0xfe)]).stream)
    expect([notText.code, notText.json().error.code]).toEqual([2, "VALIDATION_ERROR"])
    expect(notText.json().error.message).toContain("--binary")
    await writeFile(`${env.XONAVA_SECRETS_FILE!}.lock`, "held")
    expect((await cli(["secrets", "set", "a", "--timeout", "50ms"], input(["wf-2"]).stream)).code).toBe(5)
    await rm(`${env.XONAVA_SECRETS_FILE!}.lock`)
    await writeFile(env.XONAVA_SECRETS_FILE!, "damaged")
    expect((await cli(["secrets", "list"])).code).toBe(1)
  })
})

describe("reading a value", () => {
  const signal = new AbortController().signal
  const typed = async (chunks: readonly string[], abort = signal) => {
    const stdin = input(chunks, true)
    let prompts = ""
    const result = await readSecretInput(stdin.stream, (text) => { prompts += text }, "a", abort).then((bytes) => Buffer.from(bytes).toString(), (error: unknown) => error as Error)
    // Echo is off only while reading, and only the prompt and a line end are written.
    expect(stdin.raw).toEqual([true, false])
    expect(prompts).toBe("Value of a (not shown): \n")
    expect(stdin.events.listenerCount("data")).toBe(0)
    return result
  }

  it("reads one line from a terminal without echo, with backspace", async () => {
    expect(await typed(["wf-", "1x\u007f", "y\b", "\u001b[A", "\r"])).toBe("wf-1")
    expect(await typed(["wf-2\n"])).toBe("wf-2")
    expect(await typed(["wf-3\r\n"])).toBe("wf-3")
    expect(await typed(["wf-4\u0004"])).toBe("wf-4")
  })

  it("stops at Ctrl-C, and refuses a pasted value of several lines", async () => {
    expect(await typed([`${MARKER}\u0003`])).toBeInstanceOf(CancelledError)
    const refused = await typed([`${MARKER}\nsecond`])
    expect(refused).toBeInstanceOf(ValidationError)
    expect((refused as Error).message).not.toContain(MARKER)
    expect(await typed(["x".repeat(65_537)])).toBeInstanceOf(ValidationError)
  })

  it("refuses a terminal that cannot turn echo off, and an input that is too long or fails", async () => {
    const { setRawMode: _, ...noRaw } = input([], true).stream
    await expect(readSecretInput(noRaw, () => undefined, "a", signal)).rejects.toBeInstanceOf(ValidationError)
    await expect(readSecretInput(input(["x".repeat(65_539)]).stream, () => undefined, "a", signal)).rejects.toBeInstanceOf(ValidationError)
    const failing = input([])
    const stream: SecretInputStream = { ...failing.stream, resume: () => queueMicrotask(() => failing.events.emit("error", new Error(MARKER))) }
    const refused = await readSecretInput(stream, () => undefined, "a", signal).catch((error: unknown) => error as Error)
    expect((refused as Error).message).not.toContain(MARKER)
  })

  it("stops when cancelled, before or while reading", async () => {
    const controller = new AbortController()
    const waiting = input([])
    const pending = readSecretInput({ ...waiting.stream, resume: () => undefined }, () => undefined, "a", controller.signal)
    controller.abort()
    await expect(pending).rejects.toBeInstanceOf(CancelledError)
    await expect(readSecretInput(input([]).stream, () => undefined, "a", controller.signal)).rejects.toBeInstanceOf(CancelledError)
  })
})

describe("xonava secrets as a real process", () => {
  const BIN = resolve(import.meta.dirname, "../../../dist/cli/bin.js")
  const run = (argv: readonly string[], stdin: string) => new Promise<{ code: number | null; output: string }>((done) => {
    const child = spawn(process.execPath, [BIN, ...argv], { env: { ...process.env, ...env }, stdio: ["pipe", "pipe", "pipe"] })
    let output = ""
    for (const stream of [child.stdout, child.stderr]) stream.on("data", (chunk: Buffer) => { output += chunk.toString() })
    child.stdin.end(stdin)
    child.on("close", (code) => done({ code, output }))
  })

  it("reads the value from a pipe and exits", async () => {
    if (!existsSync(BIN)) throw new Error(`${BIN} is missing: run npm run build before the adapters tests`)
    expect((await run(["secrets", "generate-key"], "")).code).toBe(0)
    const set = await run(["secrets", "set", "a"], `${MARKER}\n`)
    expect(set).toEqual({ code: 0, output: "Set a version 1 (key k1).\n" })
    expect((await run(["secrets", "list"], "")).output).not.toContain(MARKER)
    expect(await read("a")).toBe(MARKER)
  })
})
