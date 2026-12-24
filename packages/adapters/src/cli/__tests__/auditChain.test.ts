// @ts-nocheck
import { mkdtemp, readFile, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { describe, expect, it } from "vitest"
import { runCli, parseCommandLine, UsageError, EXIT } from ".."
import { decodeAuditCheckpoints, type AuditVerification } from "@xonava/core/events"
import type { CliAuditChain } from "../auditChain"

const verified: AuditVerification = { status: "verified", findings: [], scopes: [{ scope: "g", linked: 3, headSeq: 3, headMac: "a".repeat(64), prunedThroughSeq: 1 }], unprotected: 2, pending: { count: 1, oldestAtMs: 5 }, erased: 0, anchored: false, activated: false, unsealed: 0 }
const checkpoint = { scope: "g", seq: 3, mac: "a".repeat(64), at: 1, kid: "k1", sig: "b".repeat(64) }

function fakeChain(over: Partial<CliAuditChain> = {}): CliAuditChain & { calls: unknown[] } {
  const calls: unknown[] = []
  return Object.assign({
    async activate() { calls.push(["activate"]); return { adopted: 5, at: 1 } },
    async link(options?: unknown) { calls.push(["link", options]); return { linked: 4, scopes: 2, conflicts: 1 } },
    async verify(options?: unknown) { calls.push(["verify", options]); return verified },
    async publishCheckpoints(sink: { publish(c: typeof checkpoint): Promise<void> }) { calls.push(["checkpoint"]); await sink.publish(checkpoint); return [checkpoint] },
    async *export() { calls.push(["export"]); yield "line-1\n"; yield "line-2\n" },
  } as CliAuditChain, over, { calls })
}

async function exec(argv: string[], chain: CliAuditChain | undefined) {
  const out: string[] = []; const err: string[] = []
  const code = await runCli(argv, { stdout: (t) => out.push(t), stderr: (t) => err.push(t), signal: new AbortController().signal, env: {}, loadConfig: async () => ({ config: {} as never, ...(chain ? { auditChain: chain } : {}) }) })
  return { code, out: out.join(""), err: err.join("") }
}

describe("xonava audit", () => {
  it("parses each command and refuses the wrong flags and arguments", () => {
    expect(parseCommandLine(["audit", "verify", "--anchors", "a.log", "--config", "c.mjs"])).toMatchObject({ kind: "audit", command: { name: "verify", anchors: "a.log" } })
    expect(parseCommandLine(["audit", "link", "--limit", "5", "--config", "c.mjs"])).toMatchObject({ command: { name: "link", limit: 5 } })
    for (const argv of [["audit"], ["audit", "nope"], ["audit", "verify", "extra"], ["audit", "verify", "--limit", "1"], ["audit", "link", "--anchors", "x"], ["audit", "checkpoint"], ["audit", "export", "--yes"]]) expect(() => parseCommandLine(argv), argv.join(" ")).toThrow(UsageError)
  })

  it("verify prints what is and is not proved, and exits 0 when verified", async () => {
    const chain = fakeChain()
    const run = await exec(["audit", "verify", "--config", "c.mjs"], chain)
    expect(run.code).toBe(EXIT.ok)
    expect(run.out).toContain("audit chain: verified")
    expect(run.out).toContain("unprotected (no chain, not tampering): 2")
    expect(run.out).toContain("no anchor given")
    expect((await exec(["audit", "verify", "--json", "--config", "c.mjs"], chain)).out).toContain('"status":"verified"')
  })

  it("exits 1 for tampering and 6 for a record that could not be checked, naming the finding", async () => {
    const tampered = fakeChain({ async verify() { return { ...verified, status: "tampered", findings: [{ kind: "chain-gap", scope: "g", fromSeq: 2, toSeq: 2, detail: "Sequence 2 of scope g is missing." }] } } })
    const run = await exec(["audit", "verify", "--config", "c.mjs"], tampered)
    expect(run.code).toBe(EXIT.failure)
    expect(run.out).toContain("chain-gap: Sequence 2 of scope g is missing.")
    expect((await exec(["audit", "verify", "--config", "c.mjs"], fakeChain({ async verify() { return { ...verified, status: "unverifiable" } } }))).code).toBe(EXIT.configuration)
  })

  it("activates once and says what to do next; verify tells when protection was never activated", async () => {
    const chain = fakeChain()
    const result = await exec(["audit", "activate", "--config", "c.mjs"], chain)
    expect(result).toMatchObject({ code: EXIT.ok })
    expect(result.out).toContain("5 existing record(s) sealed")
    expect(chain.calls).toEqual([["activate"]])
    expect((await exec(["audit", "verify", "--config", "c.mjs"], chain)).out).toContain("protection was never activated")
    expect((await exec(["audit", "verify", "--config", "c.mjs"], fakeChain({ verify: async () => ({ ...verified, activated: true, unsealed: 2 }) }))).out).toContain("protection activated: 2 record(s) without a seal")
  })

  it("passes the anchors file to the verifier and appends checkpoints to it", async () => {
    const dir = await mkdtemp(join(tmpdir(), "audit-cli-"))
    const file = join(dir, "anchors.log")
    const chain = fakeChain()
    expect((await exec(["audit", "checkpoint", "--anchors", file, "--config", "c.mjs"], chain)).out).toContain("published 1 checkpoint")
    expect((await exec(["audit", "checkpoint", "--anchors", file, "--config", "c.mjs"], chain)).code).toBe(EXIT.ok)
    expect(decodeAuditCheckpoints(await readFile(file, "utf8"))).toHaveLength(2)
    await exec(["audit", "verify", "--anchors", file, "--config", "c.mjs"], chain)
    expect((chain.calls.at(-1) as [string, { anchors: unknown[] }])[1].anchors).toHaveLength(2)
    await writeFile(file, "not a checkpoint\n")
    expect((await exec(["audit", "verify", "--anchors", file, "--config", "c.mjs"], chain)).code).not.toBe(EXIT.ok)
  })

  it("links, and exports to stdout or a file", async () => {
    const dir = await mkdtemp(join(tmpdir(), "audit-cli-"))
    const chain = fakeChain()
    expect((await exec(["audit", "link", "--limit", "9", "--config", "c.mjs"], chain)).out).toContain("linked 4 record(s) in 2 scope(s); 1 lost race(s) retried")
    expect(chain.calls[0]).toEqual(["link", { limit: 9 }])
    expect((await exec(["audit", "export", "--config", "c.mjs"], chain)).out).toBe("line-1\nline-2\n")
    const out = join(dir, "export.jsonl")
    expect((await exec(["audit", "export", "--out", out, "--config", "c.mjs"], chain)).out).toContain("exported 2 line(s)")
    expect(await readFile(out, "utf8")).toBe("line-1\nline-2\n")
  })

  it("is a configuration failure when the module exports no chain", async () => {
    const run = await exec(["audit", "verify", "--config", "c.mjs"], undefined)
    expect(run.code).toBe(EXIT.configuration)
    expect(run.err).toContain("exports no `auditChain`")
  })
})
