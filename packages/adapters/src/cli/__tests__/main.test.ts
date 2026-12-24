// @ts-nocheck
import { EventEmitter } from "node:events"
import { describe, expect, it } from "vitest"
import { delivery, harness, job } from "../../../../core/src/admin/__tests__/adminFixtures"
import { main, type CliProcess } from ".."

function fakeProcess(argv: string[], env: Record<string, string | undefined> = {}) {
  const emitter = new EventEmitter()
  const out: string[] = []; const err: string[] = []; const exits: number[] = []
  const proc: CliProcess = {
    argv: ["node", "xonava", ...argv], env,
    stdout: { write: (text) => out.push(text) }, stderr: { write: (text) => err.push(text) },
    on: (_event, listener) => emitter.on("SIGINT", listener),
    exit: ((code: number) => { exits.push(code); throw new Error("exit") }) as never,
  }
  return { proc, out, err, exits, interrupt: () => emitter.emit("SIGINT") }
}

describe("main", () => {
  it("runs the command line after the node and script arguments and reads the config from the environment", async () => {
    const h = harness({ jobSeed: [job("j1")] })
    const run = fakeProcess(["--json", "jobs", "get", "j1"], { XONAVA_CONFIG: "env.js" })
    let loaded = ""
    expect(await main(run.proc, async (path) => { loaded = path; return { config: h.config } })).toBe(0)
    expect(loaded).toBe("env.js")
    expect(JSON.parse(run.out.join(""))).toMatchObject({ ok: true, result: { id: "j1" } })
    expect(run.err).toEqual([])
  })

  it("writes failures to stderr", async () => {
    const run = fakeProcess(["jobs", "list"])
    expect(await main(run.proc)).toBe(2)
    expect(run.err.join("")).toContain("No operations config module was given, so there is nothing to act on. Fix: pass --config <module> or set XONAVA_CONFIG.\nRun xonava --help for usage.\n")
  })

  it("aborts the running action on the first SIGINT and exits at once on the second", async () => {
    const h = harness({ jobSeed: [job("j1")], outboxSeed: [delivery("m1", { kind: "platform", platformKey: "default" })] })
    const run = fakeProcess(["--config", "c", "jobs", "list"])
    const started = main(run.proc, async () => { run.interrupt(); return { config: h.config } })
    expect(await started).toBe(130)
    expect(run.exits).toEqual([])
    expect(() => { run.interrupt() }).toThrow("exit")
    expect(run.exits).toEqual([130])
  })
})
