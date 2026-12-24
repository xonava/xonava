// @ts-nocheck
import { describe, expect, it } from "vitest"
import { encodeExecutionScopeId } from "@xonava/core/domain"
import { delivery, harness, job, workflow, type Harness } from "../../../../core/src/admin/__tests__/adminFixtures"
import { testAuthority } from "../../../../core/src/execution/__tests__/authorityFixtures"
import { createWorkflowRegistry, defineWorkflow } from "@xonava/core/workflow"
import { classifyFailure, EXIT, parseCommandLine, parseDuration, runCli, UsageError, usage } from ".."

const platformScopeId = encodeExecutionScopeId({ kind: "platform", platformKey: "default" })

function run(h: Harness, argv: string[], signal: AbortSignal = new AbortController().signal) {
  const out: string[] = []; const err: string[] = []; let closed = 0
  const done = runCli(argv, {
    stdout: (text) => out.push(text), stderr: (text) => err.push(text), signal, env: {},
    loadConfig: async () => ({ config: h.config, close: () => { closed += 1 } }),
  })
  return done.then((code) => ({ code, out: out.join(""), err: err.join(""), closed }))
}

describe("parseCommandLine", () => {
  it("maps flags to the core action shape", () => {
    const parsed = parseCommandLine(["--config", "c.js", "--json", "--timeout", "2m", "jobs", "list", "--status", "failed", "--type", "email.send", "--scope", "tenant:t1", "--limit", "5"])
    expect(parsed).toEqual({ kind: "run", globals: { config: "c.js", json: true, timeoutMs: 120_000 }, action: { action: "jobs.list", status: "failed", jobType: "email.send", scope: { kind: "tenant", tenantId: "t1" }, limit: 5 } })
  })
  it("never confirms without --yes", () => {
    const withoutYes = parseCommandLine(["jobs", "retry", "j1"])
    const withYes = parseCommandLine(["jobs", "retry", "j1", "--yes"])
    expect(withoutYes.kind === "run" && withoutYes.action.confirm).toBe(false)
    expect(withYes.kind === "run" && withYes.action.confirm).toBe(true)
  })
  it("maps the outbox, workflow and prune commands", () => {
    expect(parseCommandLine(["outbox", "retry", "m1", "--scope-id", "s", "--yes"])).toMatchObject({ action: { action: "outbox.retry", messageId: "m1", scopeId: "s", confirm: true } })
    expect(parseCommandLine(["outbox", "list", "--status", "dead_lettered"])).toMatchObject({ action: { action: "outbox.list", state: "dead_lettered" } })
    expect(parseCommandLine(["outbox", "prune", "--ttl", "7d", "--yes", "--max-batches", "3"])).toMatchObject({ action: { action: "outbox.prune", publishedTtlMs: 604_800_000, maxBatches: 3 } })
    expect(parseCommandLine(["workflows", "list", "--scope", "platform:default", "--type", "order", "--include-variables"])).toMatchObject({ action: { action: "workflows.list", scope: { kind: "platform", platformKey: "default" }, workflowType: "order", includeVariables: true } })
    expect(parseCommandLine(["jobs", "cancel", "j1", "--force", "--reason", "stuck", "--yes"])).toMatchObject({ action: { action: "jobs.cancel", force: true, reason: "stuck" } })
  })
  it("uses XONAVA_CONFIG and prints help", () => {
    expect(parseCommandLine(["jobs", "list"], { XONAVA_CONFIG: "env.js" })).toMatchObject({ globals: { config: "env.js" } })
    expect(parseCommandLine(["--help"]).kind).toBe("help")
    expect(parseCommandLine([]).kind).toBe("help")
    expect(usage()).toContain("jobs cancel <job-id>")
  })
  it.each([
    [["jobs"]], [["jobs", "nope"]], [["nope", "list"]], [["jobs", "get"]], [["jobs", "get", "a", "b"]], [["jobs", "list", "--yes"]], [["jobs", "list", "--limit", "0"]],
    [["jobs", "list", "--limit", "1.5"]], [["jobs", "list", "--scope", "x"]], [["workflows", "list", "--scope", "tenant"]], [["jobs", "prune", "--older-than", "10"]],
    [["jobs", "list", "--bogus"]], [["jobs", "list", "--timeout", "0s"]], [["__proto__", "x"]], [["jobs", "constructor"]],
  ])("refuses %j with a usage error", (argv) => {
    if (argv.length === 1 && argv[0] === "jobs") { expect(() => parseCommandLine(argv)).toThrow(UsageError); return }
    expect(() => parseCommandLine(argv)).toThrow(UsageError)
  })
  it("parses durations strictly", () => {
    expect(parseDuration("500ms", "x")).toBe(500)
    expect(parseDuration("1d", "x")).toBe(86_400_000)
    expect(() => parseDuration("1w", "x")).toThrow(UsageError)
    expect(() => parseDuration("0s", "x")).toThrow(UsageError)
  })
})

describe("runCli", () => {
  it("lists jobs as a table and as json", async () => {
    const h = harness({ jobSeed: [job("j1"), job("j2", { status: "failed", lastError: "boom" })] })
    const text = await run(h, ["--config", "c", "jobs", "list", "--scope", "platform".replace("platform", "platform")])
    expect(text.code).toBe(0); expect(text.out).toContain("j2"); expect(text.out).toContain("boom"); expect(text.closed).toBe(1)
    const json = await run(h, ["--config", "c", "--json", "jobs", "get", "j1"])
    expect(json.code).toBe(0)
    expect(JSON.parse(json.out)).toMatchObject({ ok: true, action: "jobs.get", exitCode: 0, result: { id: "j1", status: "pending" } })
    expect(json.out.endsWith("\n")).toBe(true)
  })
  it("retries a failed job only with --yes and exits 2 without it", async () => {
    const h = harness({ jobSeed: [job("j1", { status: "failed" })] })
    const refused = await run(h, ["--config", "c", "jobs", "retry", "j1"])
    expect(refused.code).toBe(EXIT.usage); expect(refused.err).toContain("confirmation")
    expect(h.jobs.admin.requeue).not.toHaveBeenCalled()
    const ok = await run(h, ["--config", "c", "jobs", "retry", "j1", "--yes"])
    expect(ok.code).toBe(0); expect(ok.out).toBe("applied\n")
    expect(h.audits.map((record) => record.action)).toContain("admin.jobs.retry")
  })
  it("exits 5 when a change is not applied and 4 when the target is missing", async () => {
    const h = harness({ jobSeed: [job("j1", { status: "succeeded" })] })
    const notApplied = await run(h, ["--config", "c", "--json", "jobs", "retry", "j1", "--yes"])
    expect(notApplied.code).toBe(EXIT.notApplied)
    expect(JSON.parse(notApplied.out)).toMatchObject({ ok: false, result: { applied: false } })
    const missing = await run(h, ["--config", "c", "jobs", "get", "nope"])
    expect(missing.code).toBe(EXIT.notFound)
  })
  it("requires force to cancel a leased job", async () => {
    const h = harness({ jobSeed: [job("j1", { status: "running", leaseOwner: "w1", leaseExpiresAt: new Date("2030-01-01T01:00:00.000Z") })] })
    const denied = await run(h, ["--config", "c", "jobs", "cancel", "j1", "--yes"])
    expect(denied.code).toBe(EXIT.notApplied)
    expect(h.jobs.store.cancel).not.toHaveBeenCalled()
    const forced = await run(h, ["--config", "c", "jobs", "cancel", "j1", "--yes", "--force"])
    expect(forced.code).toBe(0)
  })
  it("migrates a workflow instance through the operations CLI, audited like any operator action", async () => {
    const scope = { kind: "platform", platformKey: "default" } as const
    const registry = createWorkflowRegistry([{ type: "order", from: 1, to: 2, upcast: (value) => ({ ...(value as object), migrated: true }) }])
    for (const version of [1, 2]) registry.register(defineWorkflow({ type: "order", version, initialStep: "pay", steps: { pay: { name: "pay", datasource: "primary", execute: async () => ({ kind: "complete" }) } }, decodeVariables: (value) => value as Record<string, unknown> }))
    const h = harness({ workflowSeed: [workflow("w1", { executionScope: scope, authority: testAuthority(scope) })], registry })
    const unconfirmed = await run(h, ["--config", "c", "workflows", "migrate", "w1", "--to-version", "2"])
    expect(unconfirmed.code).toBe(EXIT.usage)
    expect((await run(h, ["--config", "c", "workflows", "migrate", "w1", "--yes"])).code).toBe(EXIT.usage)
    expect((await run(h, ["--config", "c", "workflows", "migrate", "w1", "--to-version", "1", "--yes"])).code).toBe(EXIT.usage)
    const migrated = await run(h, ["--config", "c", "workflows", "migrate", "w1", "--to-version", "2", "--yes"])
    expect(migrated.code).toBe(0); expect(migrated.out).toContain("applied (version 1 -> 2)")
    expect(h.audits.map((record) => record.action)).toEqual(["admin.workflows.migrate"])
    const again = await run(h, ["--config", "c", "workflows", "migrate", "w1", "--to-version", "2", "--yes"])
    expect(again.code).toBe(EXIT.usage)
    expect((await run(h, ["--config", "c", "workflows", "get", "w1"])).out).toContain("workflowVersion: 2")
  })
  it("runs workflow and outbox commands", async () => {
    const stuck = workflow("w1", { status: "compensation_failed", compensationStack: ["undo"], executionScope: { kind: "platform", platformKey: "default" } })
    const h = harness({ workflowSeed: [stuck], outboxSeed: [delivery("m1", { kind: "platform", platformKey: "default" })] })
    expect((await run(h, ["--config", "c", "workflows", "retry", "w1", "--yes"])).code).toBe(0)
    expect((await run(h, ["--config", "c", "outbox", "list", "--status", "dead_lettered"])).out).toContain("m1")
    expect((await run(h, ["--config", "c", "outbox", "retry", "m1", "--scope-id", platformScopeId, "--yes"])).code).toBe(0)
    const pruned = await run(h, ["--config", "c", "outbox", "prune", "--ttl", "7d", "--yes"])
    expect(pruned.code).toBe(0); expect(pruned.out).toContain("deleted 0")
  })
  it("exits 3 when the application's authorization denies", async () => {
    const h = harness({ jobSeed: [job("j1", { status: "failed" })], authorize: () => ({ allowed: false, reason: "no" }) as never })
    const result = await run(h, ["--config", "c", "--json", "jobs", "retry", "j1", "--yes"])
    expect(result.code).toBe(EXIT.denied)
    expect(JSON.parse(result.out)).toMatchObject({ ok: false, error: { code: "FORBIDDEN" } })
    expect(h.jobs.admin.requeue).not.toHaveBeenCalled()
  })
  it("exits 130 when interrupted before the action runs", async () => {
    const h = harness({ jobSeed: [job("j1")] })
    const controller = new AbortController(); controller.abort()
    const result = await run(h, ["--config", "c", "jobs", "list"], controller.signal)
    expect(result.code).toBe(EXIT.interrupted)
    expect(h.jobs.admin.list).not.toHaveBeenCalled()
  })
  it("reports usage, missing config and config load failures", async () => {
    const h = harness()
    expect((await run(h, ["jobs", "list"])).code).toBe(EXIT.usage)
    expect((await run(h, ["bogus"])).err).toContain("Unknown command")
    const failing = await runCli(["--config", "c", "jobs", "list"], { stdout: () => {}, stderr: () => {}, signal: new AbortController().signal, loadConfig: async () => { throw new Error("x") } })
    expect(failing).toBe(EXIT.failure)
    const invalid = await runCli(["--config", "c", "jobs", "list"], { stdout: () => {}, stderr: () => {}, signal: new AbortController().signal, loadConfig: async () => ({ config: {} as never }) })
    expect(invalid).toBe(EXIT.configuration)
  })
  it("does not let a failing close change the exit code", async () => {
    const h = harness({ jobSeed: [job("j1")] })
    const code = await runCli(["--config", "c", "jobs", "get", "j1"], { stdout: () => {}, stderr: () => {}, signal: new AbortController().signal, loadConfig: async () => ({ config: h.config, close: () => { throw new Error("close") } }) })
    expect(code).toBe(0)
  })
  it("prints help with exit 0", async () => {
    const result = await run(harness(), ["--help"])
    expect(result.code).toBe(0); expect(result.out).toContain("Usage: xonava")
  })
})

describe("classifyFailure", () => {
  it("classifies by code, committed flag and interruption", () => {
    expect(classifyFailure({ committed: true, message: "m" }, false).exitCode).toBe(EXIT.committedButFailed)
    expect(classifyFailure(Object.assign(new Error("t"), { code: "TIMEOUT" }), false).exitCode).toBe(EXIT.timeout)
    expect(classifyFailure(Object.assign(new Error("t"), { code: "FORBIDDEN" }), false).exitCode).toBe(EXIT.denied)
    expect(classifyFailure(new Error("t"), true).exitCode).toBe(EXIT.interrupted)
    expect(classifyFailure(Object.assign(new Error("t"), { name: "AbortError" }), false).exitCode).toBe(EXIT.interrupted)
    expect(classifyFailure("plain", false)).toMatchObject({ exitCode: EXIT.failure, message: "plain" })
    expect(classifyFailure(Object.assign(new Error("t"), { code: "toString" }), false).exitCode).toBe(EXIT.failure)
  })
})
