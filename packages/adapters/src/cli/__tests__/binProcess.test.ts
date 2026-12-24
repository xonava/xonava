// @ts-nocheck
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process"
import { existsSync } from "node:fs"
import { resolve } from "node:path"
import { afterEach, beforeAll, describe, expect, it } from "vitest"

const BIN = resolve(import.meta.dirname, "../../../dist/cli/bin.js")
const CONFIG = resolve(import.meta.dirname, "fixtures/blockingConfig.mjs")
const children = new Set<ChildProcessWithoutNullStreams>()

/** A real `xonava` process plus a way to wait for a line on its stdout (the readiness protocol of the fixture). */
function start(mode: "cooperative" | "stubborn") {
  const child = spawn(process.execPath, [BIN, "--config", CONFIG, "jobs", "get", "j1"], { env: { ...process.env, XONAVA_FIXTURE_MODE: mode }, stdio: ["ignore", "pipe", "pipe"] }) as unknown as ChildProcessWithoutNullStreams
  children.add(child)
  let seen = ""
  const waiters: { line: string; resolve: () => void }[] = []
  child.stdout.setEncoding("utf8")
  child.stdout.on("data", (chunk: string) => {
    seen += chunk
    for (const waiter of [...waiters]) if (seen.split("\n").includes(waiter.line)) { waiters.splice(waiters.indexOf(waiter), 1); waiter.resolve() }
  })
  const stderr: string[] = []
  child.stderr.setEncoding("utf8"); child.stderr.on("data", (chunk: string) => stderr.push(chunk))
  const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((done) => child.once("exit", (code, signal) => done({ code, signal })))
  const line = (text: string) => new Promise<void>((done) => { if (seen.split("\n").includes(text)) done(); else waiters.push({ line: text, resolve: done }) })
  return { child, line, exited, output: () => seen, stderr: () => stderr.join("") }
}

describe("the xonava bin as a real process", () => {
  beforeAll(() => { if (!existsSync(BIN)) throw new Error(`${BIN} is missing: run npm run build before the adapters tests`) })
  afterEach(() => { for (const child of children) child.kill("SIGKILL"); children.clear() })

  it("aborts the running action on SIGINT and exits 130", async () => {
    const run = start("cooperative")
    await run.line("ACTION_READY")
    expect(run.output()).not.toContain("ABORT_SIGNAL_FIRED")
    run.child.kill("SIGINT")
    expect(await run.exited).toEqual({ code: 130, signal: null })
    expect(run.output().split("\n")).toContain("ABORT_SIGNAL_FIRED")
  })

  it("aborts on the first SIGINT, then exits 130 at once on the second even though the action never stops", async () => {
    const run = start("stubborn")
    await run.line("ACTION_READY")
    run.child.kill("SIGINT")
    await run.line("ABORT_SIGNAL_FIRED")
    expect(run.child.exitCode).toBeNull()
    run.child.kill("SIGINT")
    expect(await run.exited).toEqual({ code: 130, signal: null })
  })
})
