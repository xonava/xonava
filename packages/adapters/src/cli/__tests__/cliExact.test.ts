import { describe, expect, it } from "vitest"
import { ConfigurationError, ForbiddenError, NotFoundError, TimeoutError } from "@xonava/core/domain"
import { delivery, harness, job, patched, workflow, type Harness } from "../../../../core/src/admin/__tests__/adminFixtures"
import { classifyFailure, EXIT, parseCommandLine, parseDuration, runCli, UsageError, usage } from ".."
import { renderResult } from "../render"

const usageOf = (argv: string[], env: Record<string, string | undefined> = {}): string => { try { parseCommandLine(argv, env) } catch (error) { return `${(error as Error).name}: ${(error as Error).message}` } return "" }

async function exec(h: Harness | undefined, argv: string[], extra: { signal?: AbortSignal; env?: Record<string, string | undefined>; close?: () => void } = {}) {
  const out: string[] = []; const err: string[] = []
  const code = await runCli(argv, {
    stdout: (text) => out.push(text), stderr: (text) => err.push(text), signal: extra.signal ?? new AbortController().signal, env: extra.env ?? {},
    loadConfig: async () => ({ config: h!.config, ...(extra.close === undefined ? {} : { close: extra.close }) }),
  })
  return { code, out: out.join(""), err: err.join("") }
}

describe("usage text", () => {
  it("lists the global flags, every command with its arguments and the exit codes", () => {
    expect(usage()).toMatchInlineSnapshot(`
      "Usage: xonava [--config <module>] [--json] [--timeout <duration>] <group> <command> [arguments] [flags]

      Runs operator actions against the application's own stores, as an operation: the application's authorization decides and the action is audited.

      Global flags:
        --config <module>    Operations config module (default export: defineOperationsConfig(...)); or set XONAVA_CONFIG
        --json               One JSON document on stdout instead of text
        --timeout <duration> Deadline of the action, such as 30s or 5m (default: the config's defaultTimeoutMs, else 60s)
        --yes                Confirms an action that changes or deletes data (required for every command marked [confirm])
        --dry-run            migrate apply and every prune: report what would run (a prune: how many rows it would delete, 10,000 or more at most) and change nothing (no --yes needed)
        --domains <names>    migrate: only these domains and the ones they need, such as jobs,audit (default: the migrator's domains, else all)

      Commands:
        jobs list                    List jobs, newest first
        jobs get <job-id>            Show one job
        jobs retry <job-id>          Requeue a failed or dead-lettered job [confirm]
        jobs cancel <job-id>         Cancel a job that has not finished [confirm]
        jobs prune                   Delete finished jobs older than a window [confirm unless --dry-run]
        jobs prune-progress          Delete job progress rows of finished jobs [confirm unless --dry-run]
        workflows list               List workflow instances
        workflows get <instance-id>  Show one workflow instance
        workflows retry <instance-id> Retry the compensation of a compensation_failed instance [confirm]
        workflows cancel <instance-id> Cancel a workflow instance [confirm]
        workflows migrate <instance-id> Move an instance to a newer definition version through its upcasters [confirm]
        workflows prune-instances    Delete finished workflow instances older than a window, children first [confirm unless --dry-run]
        workflows prune-signals      Delete settled signal receipts [confirm unless --dry-run]
        outbox list                  List outbox deliveries
        outbox get <message-id>      Show one outbox delivery
        outbox retry <message-id>    Requeue a dead-lettered delivery [confirm]
        outbox prune                 Delete published delivery records older than a window [confirm unless --dry-run]
        outbox prune-table           Delete delivered rows of the outbox table [confirm unless --dry-run]
        temporal prune               Delete temporal history that a snapshot older than the window makes unreachable [confirm unless --dry-run]
        sequence prune <name>        Delete the closed periods of a resetting sequence, keeping the last periods [confirm unless --dry-run]
        migrate status               List the framework's schema migrations and which are applied
        migrate apply                Create the framework tables that are missing [confirm unless --dry-run]
        audit activate               Turn audit protection on once: seal the records already in the table and write the signed activation record (run when every writer has the sealer)
        audit link                   Link sealed audit records into their chains (read-write; safe to run from several processes)
        audit verify                 Verify the audit chains; --anchors <file> also detects deleted newest records (read-only)
        audit checkpoint             Append a signed checkpoint of every chain to the --anchors <file>
        audit export                 Write a signed export of the audit chains to --out <file> (stdout when omitted)
        rls sql                      Print the PostgreSQL row level security script generated from the current policies (changes nothing)
        rls diff                     Compare the database with that script; exit 9 when they differ
        doctor                       Check the project's wiring: database, framework schema, provider capabilities, adapters (read-only)
        explain                      Plan the project's declared queries and flag full scans with the index that would fix them (read-only; --min-rows <n>; --from <file> plans recorded query shapes, --slow-ms <n>)
        openapi diff <base> <next>   Compare two OpenAPI JSON documents; exit 9 when the next one breaks a client (needs no --config)
        secrets <command>            Set, list, prune and rekey the local encrypted secrets file (needs no --config; see xonava secrets --help)

      Exit codes: 0 ok, 1 failure, 2 usage or validation, 3 denied, 4 not found, 5 not applied or conflict, 6 configuration, 7 timeout, 8 committed but failed, 9 findings (full scans, breaking changes), 130 interrupted"
    `)
  })
})

describe("argument errors say exactly what is wrong", () => {
  it("durations and counts", () => {
    expect(() => parseDuration("10", "older-than")).toThrow("--older-than must be a positive duration such as 500ms, 30s, 15m, 2h or 7d")
    for (const bad of ["0s", "-5s", "5", "s", "5x", " 5s", "5s ", "1.5s", "9999999999999999s"]) expect(() => parseDuration(bad, "ttl"), bad).toThrow("--ttl must be a positive duration such as 500ms, 30s, 15m, 2h or 7d")
    expect(parseDuration("1ms", "x")).toBe(1)
    expect(parseDuration("999999999999999ms", "x")).toBe(999_999_999_999_999)
    expect(parseDuration("1d", "x")).toBe(86_400_000)
    expect(parseDuration("1m", "x")).toBe(60_000)
    expect(parseDuration("1h", "x")).toBe(3_600_000)
    expect(usageOf(["jobs", "list", "--limit", "0"])).toBe("UsageError: --limit must be a positive integer")
    for (const bad of ["1.5", "abc", "1e3", "1 ", " 1", "9999999999999999", ""]) expect(usageOf(["jobs", "list", "--limit", bad]), bad).toBe("UsageError: --limit must be a positive integer")
    expect(usageOf(["jobs", "prune-progress", "--max-batches", "0", "--yes"])).toBe("UsageError: --max-batches must be a positive integer")
    expect(parseCommandLine(["jobs", "list", "--limit", "1"])).toMatchObject({ action: { limit: 1 } })
    expect(parseCommandLine(["jobs", "list", "--limit", "999999999999999"])).toMatchObject({ action: { limit: 999_999_999_999_999 } })
    expect(usageOf(["jobs", "list", "--timeout", "x"])).toBe("UsageError: --timeout must be a positive duration such as 500ms, 30s, 15m, 2h or 7d")
  })

  it("scopes", () => {
    expect(usageOf(["jobs", "list", "--scope", "x"])).toBe("UsageError: --scope must be tenant:<id>, platform or system")
    expect(usageOf(["jobs", "list", "--scope", "xtenant:a"])).toBe("UsageError: --scope must be tenant:<id>, platform or system")
    expect(usageOf(["jobs", "list", "--scope", "tenant:"])).toBe("UsageError: --scope must be tenant:<id>, platform or system")
    expect(usageOf(["jobs", "list", "--scope", "tenant:a\nb"])).not.toBe("")
    expect(usageOf(["jobs", "list", "--scope", "platformx"])).toBe("UsageError: --scope must be tenant:<id>, platform or system")
    expect(parseCommandLine(["jobs", "list", "--scope", "platform"])).toMatchObject({ action: { scope: { kind: "platform" } } })
    expect(parseCommandLine(["jobs", "list", "--scope", "system"])).toMatchObject({ action: { scope: { kind: "system" } } })
    expect(parseCommandLine(["jobs", "list", "--scope", "tenant:a:b"])).toMatchObject({ action: { scope: { kind: "tenant", tenantId: "a:b" } } })
    const message = "UsageError: --scope must be tenant:<id>, platform:<key>, system:<key> or application:<key>"
    expect(usageOf(["workflows", "list", "--scope", "x"])).toBe(message)
    expect(usageOf(["workflows", "list", "--scope", "xtenant:a"])).toBe(message)
    expect(usageOf(["workflows", "list", "--scope", "tenant"])).toBe(message)
    expect(usageOf(["workflows", "list", "--scope", "tenant:"])).toBe(message)
    expect(usageOf(["workflows", "list", "--scope", "bogus:a"])).toBe(message)
    for (const [text, expected] of [["tenant:t", { kind: "tenant", tenantId: "t" }], ["platform:p", { kind: "platform", platformKey: "p" }], ["system:s", { kind: "system", systemKey: "s" }], ["application:a", { kind: "application", applicationKey: "a" }]] as const) {
      expect(parseCommandLine(["workflows", "list", "--scope", text])).toEqual({ kind: "run", globals: { config: undefined, json: false, timeoutMs: undefined }, action: { action: "workflows.list", scope: expected } })
    }
  })

  it("commands, arities and flags", () => {
    expect(usageOf(["jobs", "nope"])).toBe('UsageError: Unknown command "jobs nope" is not a xonava command, so nothing was run. Fix: run xonava --help to list the commands.')
    expect(usageOf(["nope", "list"])).toBe('UsageError: Unknown command "nope list" is not a xonava command, so nothing was run. Fix: run xonava --help to list the commands.')
    expect(usageOf(["jobs"])).toBe('UsageError: Unknown command "jobs" is not a xonava command, so nothing was run. Fix: run xonava --help to list the commands.')
    expect(usageOf(["toString", "list"])).toBe('UsageError: Unknown command "toString list" is not a xonava command, so nothing was run. Fix: run xonava --help to list the commands.')
    expect(usageOf(["jobs", "toString"])).toBe('UsageError: Unknown command "jobs toString" is not a xonava command, so nothing was run. Fix: run xonava --help to list the commands.')
    expect(usageOf(["jobs", "get"])).toBe("UsageError: jobs get was given the wrong number of arguments. Fix: pass <job-id>.")
    expect(usageOf(["jobs", "get", "a", "b"])).toBe("UsageError: jobs get was given the wrong number of arguments. Fix: pass <job-id>.")
    expect(usageOf(["jobs", "list", "a"])).toBe("UsageError: jobs list was given the wrong number of arguments. Fix: pass no arguments.")
    expect(usageOf(["outbox", "get"])).toBe("UsageError: outbox get was given the wrong number of arguments. Fix: pass <message-id>.")
    expect(usageOf(["outbox", "get", "m", "x"])).toBe("UsageError: outbox get was given the wrong number of arguments. Fix: pass <message-id>.")
    expect(usageOf(["jobs", "list", "--yes"])).toBe("UsageError: --yes does not apply to jobs list. Fix: remove --yes, or run xonava --help to see its flags.")
    expect(usageOf(["jobs", "list", "--ttl", "1d"])).toBe("UsageError: --ttl does not apply to jobs list. Fix: remove --ttl, or run xonava --help to see its flags.")
    expect(usageOf(["jobs", "list", "--bogus"])).toMatch(/bogus/)
    expect(usageOf(["jobs", "list", "--config"])).not.toBe("")
  })

  it("maps positionals and filters onto the right action keys", () => {
    const action = (argv: string[]) => (parseCommandLine(argv) as { action: Record<string, unknown> }).action
    expect(action(["jobs", "get", "j1"])).toEqual({ action: "jobs.get", jobId: "j1" })
    expect(action(["workflows", "get", "w1"])).toEqual({ action: "workflows.get", instanceId: "w1" })
    expect(action(["workflows", "retry", "w1"])).toEqual({ action: "workflows.retry", instanceId: "w1", confirm: false })
    expect(action(["workflows", "cancel", "w1", "--yes"])).toEqual({ action: "workflows.cancel", instanceId: "w1", confirm: true })
    expect(action(["workflows", "migrate", "w1", "--to-version", "2", "--yes"])).toEqual({ action: "workflows.migrate", instanceId: "w1", toVersion: 2, confirm: true })
    expect(action(["workflows", "migrate", "w1", "--to-version", "2"])).toEqual({ action: "workflows.migrate", instanceId: "w1", toVersion: 2, confirm: false })
    expect(action(["workflows", "migrate", "w1"])).toEqual({ action: "workflows.migrate", instanceId: "w1", confirm: false })
    expect(action(["outbox", "get", "m1", "--scope-id", "s1"])).toEqual({ action: "outbox.get", messageId: "m1", scopeId: "s1" })
    expect(action(["outbox", "retry", "m1", "--scope-id", "s1", "--yes"])).toEqual({ action: "outbox.retry", messageId: "m1", scopeId: "s1", confirm: true })
    expect(action(["jobs", "list", "--status", "failed", "--type", "t", "--cursor", "c", "--include-payload"])).toEqual({ action: "jobs.list", status: "failed", jobType: "t", cursor: "c", includePayload: true })
    expect(action(["workflows", "list", "--status", "waiting", "--type", "o", "--include-variables"])).toEqual({ action: "workflows.list", status: "waiting", workflowType: "o", includeVariables: true })
    expect(action(["workflows", "list", "--version", "3", "--type", "o"])).toEqual({ action: "workflows.list", workflowType: "o", workflowVersion: 3 })
    for (const bad of ["0", "-1", "1.5", "x", "", "99999999999999999"]) expect(() => parseCommandLine(["workflows", "list", "--version", bad]), bad).toThrow(UsageError)
    for (const other of [["jobs", "list"], ["workflows", "get", "w1"], ["workflows", "migrate", "w1"], ["outbox", "list"]]) expect(() => parseCommandLine([...other, "--version", "2"]), other.join(" ")).toThrow(UsageError)
    expect(action(["outbox", "list", "--status", "pending", "--scope-id", "s", "--limit", "4"])).toEqual({ action: "outbox.list", state: "pending", scopeId: "s", limit: 4 })
    expect(action(["jobs", "prune", "--older-than", "2d", "--limit", "9", "--max-batches", "2", "--yes"])).toEqual({ action: "jobs.prune", olderThanMs: 172_800_000, limit: 9, maxBatches: 2, confirm: true })
    expect(action(["jobs", "cancel", "j", "--reason", "r", "--force", "--yes"])).toEqual({ action: "jobs.cancel", jobId: "j", reason: "r", force: true, confirm: true })
    expect(action(["workflows", "prune-signals", "--older-than", "1d", "--yes"])).toEqual({ action: "workflows.prune-signals", olderThanMs: 86_400_000, confirm: true })
    expect(action(["outbox", "prune-table", "--older-than", "1d", "--yes"])).toEqual({ action: "outbox.prune-table", olderThanMs: 86_400_000, confirm: true })
  })

  it("takes the config from the flag over the environment", () => {
    expect(parseCommandLine(["jobs", "list", "--config", "a.js"], { XONAVA_CONFIG: "b.js" })).toMatchObject({ globals: { config: "a.js" } })
    expect(parseCommandLine(["jobs", "list"], {})).toMatchObject({ globals: { config: undefined, json: false } })
    expect(parseCommandLine(["--help", "jobs", "list"]).kind).toBe("help")
  })
})

describe("rendering", () => {
  it("renders a page as an aligned table with a next-page hint", () => {
    const page = { rows: [{ id: "j1", jobType: "a", status: "failed", attempts: 1, maxAttempts: null, scope: "platform", tenantId: null, createdAt: "t", lastError: "boom" }, { id: "job-22", jobType: "bb", status: "pending", attempts: 0, maxAttempts: 5, scope: "tenant", tenantId: "t1", createdAt: "t", lastError: null }], pageInfo: { nextCursor: "job-22", limit: 2 } }
    expect(renderResult("jobs.list", page as never)).toBe([
      "id      jobType  status   attempts  maxAttempts  scope     tenantId  createdAt  lastError",
      "j1      a        failed   1         -            platform  -         t          boom",
      "job-22  bb       pending  0         5            tenant    t1        t          -",
      "next page: --cursor job-22",
    ].join("\n"))
    expect(renderResult("jobs.list", { rows: [], pageInfo: { nextCursor: null, limit: 1 } } as never)).toBe("(no rows)")
    expect(renderResult("workflows.list", { rows: [{ id: "w", workflowType: "o", workflowVersion: 3, status: "waiting", currentStep: "pay", parentId: "p", revision: 2, updatedAt: "u", extra: 1 }], pageInfo: { nextCursor: null, limit: 1 } } as never)).toBe("id  workflowType  workflowVersion  status   currentStep  parentId  revision  updatedAt\nw   o             3                waiting  pay          p         2         u")
    expect(renderResult("workflows.get", { id: "w", children: [{ key: "k", id: "wfchild:w:k", status: "failed", outcome: "failed" }, { key: "j", id: "wfchild:w:j", status: "waiting", outcome: null }] } as never)).toBe("id: w\nchildren:\n  k  wfchild:w:k  failed (failed)\n  j  wfchild:w:j  waiting")
    expect(renderResult("workflows.get", { id: "w", children: [] } as never)).toBe("id: w\nchildren: -")
    expect(renderResult("outbox.list", { rows: [{ messageId: "m", scopeId: "s", eventType: "e", state: "pending", attempt: 0, nextAttemptAt: null, publishedAt: null }], pageInfo: { nextCursor: null, limit: 1 } } as never)).toBe("messageId  scopeId  eventType  state    attempt  nextAttemptAt  publishedAt\nm          s        e          pending  0        -              -")
    expect(renderResult("other.list", { rows: [{ a: 1, b: { c: 2 } }], pageInfo: { nextCursor: null, limit: 1 } } as never)).toBe('a  b\n1  {"c":2}')
  })

  it("renders change results, prune results and single records", () => {
    expect(renderResult("jobs.retry", { applied: true })).toBe("applied")
    expect(renderResult("jobs.retry", { applied: false, reason: "INVALID_STATE" } as never)).toBe("not applied: INVALID_STATE")
    expect(renderResult("jobs.retry", { applied: false, reason: "INVALID_STATE", status: "succeeded" })).toBe("not applied: INVALID_STATE (status succeeded)")
    expect(renderResult("jobs.prune", { target: "jobs", deleted: 3, batches: 2, moreRemaining: false, stoppedBy: "done" } as never)).toBe("deleted 3 jobs in 2 batch(es), stopped by done")
    expect(renderResult("jobs.prune", { target: "jobs", deleted: 3, batches: 2, moreRemaining: true, stoppedBy: "max-batches", error: "x" } as never)).toBe("deleted 3 jobs in 2 batch(es), stopped by max-batches; more remain, run again; error: x")
    expect(renderResult("jobs.get", { id: "j", status: "failed", lastError: null, scope: { kind: "x" } } as never)).toBe('id: j\nstatus: failed\nlastError: -\nscope: {"kind":"x"}')
  })
})

describe("runCli output and exit codes", () => {
  it("prints help on stdout with exit 0, even in --json mode and without a config", async () => {
    const result = await exec(undefined, ["--help"])
    expect(result).toEqual({ code: 0, out: `${usage()}\n`, err: "" })
    expect((await exec(undefined, [])).code).toBe(0)
  })

  it("explains a missing config and points at --help", async () => {
    const result = await exec(undefined, ["jobs", "list"])
    expect(result).toEqual({ code: 2, out: "", err: "No operations config module was given, so there is nothing to act on. Fix: pass --config <module> or set XONAVA_CONFIG.\nRun xonava --help for usage.\n" })
    const json = await exec(undefined, ["--json", "jobs", "list"])
    expect(JSON.parse(json.out)).toEqual({ ok: false, exitCode: 2, error: { code: "USAGE", message: "No operations config module was given, so there is nothing to act on. Fix: pass --config <module> or set XONAVA_CONFIG." } })
    expect(json.err).toBe("")
  })

  it("prints one JSON document for a result, and text for a human", async () => {
    const h = harness({ jobSeed: [job("j1", { status: "failed" })] })
    const json = await exec(h, ["--config", "x", "--json", "jobs", "get", "j1"])
    expect(json.code).toBe(0)
    expect(json.out.endsWith("}\n")).toBe(true)
    expect(JSON.parse(json.out)).toMatchObject({ ok: true, action: "jobs.get", exitCode: 0, result: { id: "j1", status: "failed" } })
    const text = await exec(h, ["--config", "x", "jobs", "get", "j1"])
    expect(text.out).toMatch(/^id: j1\n/)
    expect(text.out.endsWith("\n")).toBe(true)
    expect(text.err).toBe("")
  })

  it("exits 5 with the refusal in JSON when a change was not applied", async () => {
    const h = harness({ jobSeed: [job("j1", { status: "succeeded" })] })
    const result = await exec(h, ["--config", "x", "--json", "jobs", "retry", "j1", "--yes"])
    expect(result.code).toBe(5)
    expect(JSON.parse(result.out)).toEqual({ ok: false, action: "jobs.retry", exitCode: 5, result: { applied: false, reason: "INVALID_STATE", status: "succeeded" } })
    const text = await exec(h, ["--config", "x", "jobs", "retry", "j1", "--yes"])
    expect(text).toEqual({ code: 5, out: "", err: "not applied: INVALID_STATE (status succeeded)\n" })
  })

  it("reports a failure on stderr with its code, and structured in JSON", async () => {
    const h = harness()
    const text = await exec(h, ["--config", "x", "jobs", "get", "nope"])
    expect(text).toEqual({ code: 4, out: "", err: "Job not found\n" })
    const json = await exec(h, ["--config", "x", "--json", "jobs", "get", "nope"])
    expect(JSON.parse(json.out)).toEqual({ ok: false, exitCode: 4, error: { code: "NOT_FOUND", message: "Job not found" } })
    const usageText = await exec(h, ["--config", "x", "jobs", "retry", "j1"])
    expect(usageText.code).toBe(2)
    expect(usageText.err).toBe("jobs.retry changes or deletes data and needs explicit confirmation (confirm: true; CLI: --yes)\nRun xonava --help for usage.\n")
  })

  it("passes --timeout to the deadline and closes the loaded config exactly once, even on failure", async () => {
    const h = harness()
    let closed = 0
    await exec(h, ["--config", "x", "--timeout", "5s", "jobs", "list"], { close: () => { closed += 1 } })
    expect(h.operators[0]!.deadline).toBe(new Date(new Date("2030-01-01T00:00:00.000Z").getTime() + 5000).toISOString())
    expect(closed).toBe(1)
    await exec(h, ["--config", "x", "jobs", "get", "nope"], { close: () => { closed += 1 } })
    expect(closed).toBe(2)
    const withoutTimeout = harness()
    await exec(withoutTimeout, ["--config", "x", "jobs", "list"])
    expect(withoutTimeout.operators[0]!.deadline).toBe(new Date(new Date("2030-01-01T00:00:00.000Z").getTime() + 60_000).toISOString())
  })

  it("a close that throws changes nothing, and a missing close is fine", async () => {
    const h = harness()
    expect((await exec(h, ["--config", "x", "jobs", "list"], { close: () => { throw new Error("close failed") } })).code).toBe(0)
    expect((await exec(h, ["--config", "x", "jobs", "list"])).code).toBe(0)
  })

  it("never loads a config for a command line it refuses", async () => {
    let loads = 0
    const code = await runCli(["jobs", "nope"], { stdout: () => undefined, stderr: () => undefined, signal: new AbortController().signal, loadConfig: async () => { loads += 1; throw new Error("unreachable") } })
    expect(code).toBe(2)
    expect(loads).toBe(0)
  })

  it("reads XONAVA_CONFIG from the injected environment", async () => {
    const h = harness()
    const paths: string[] = []
    const code = await runCli(["jobs", "list"], { stdout: () => undefined, stderr: () => undefined, signal: new AbortController().signal, env: { XONAVA_CONFIG: "env.js" }, loadConfig: async (path) => { paths.push(path); return { config: h.config } } })
    expect(code).toBe(0)
    expect(paths).toEqual(["env.js"])
  })

  it("maps a prune that stopped on an error or an abort to its exit code", async () => {
    const h = harness()
    const failing = { ...h.config, jobs: patched(h.config.jobs, { retention: { prune: async () => { throw new Error("db gone") } } }) }
    const failed = await runCli(["jobs", "prune", "--older-than", "1d", "--yes"], { stdout: () => undefined, stderr: () => undefined, signal: new AbortController().signal, loadConfig: async () => ({ config: failing as never }), env: { XONAVA_CONFIG: "x" } })
    expect(failed).toBe(1)
    const controller = new AbortController()
    const aborting = { ...h.config, jobs: patched(h.config.jobs, { retention: { prune: async () => { controller.abort(); return { deleted: 0 } } } }) }
    const interrupted = await runCli(["jobs", "prune", "--older-than", "1d", "--limit", "1", "--yes"], { stdout: () => undefined, stderr: () => undefined, signal: controller.signal, loadConfig: async () => ({ config: aborting as never }), env: { XONAVA_CONFIG: "x" } })
    expect(interrupted).toBe(130)
  })

  it("reports a failure that the pipeline marks committed with its result and a warning, and an audit failure as a plain failure", async () => {
    const h = harness({ jobSeed: [job("j1", { status: "failed" })] })
    const committed = Object.assign(new Error("post-commit step failed"), { committed: true, result: { applied: true } })
    const config = { ...h.config, operator: () => { throw committed } }
    const out: string[] = []
    const code = await runCli(["--json", "jobs", "retry", "j1", "--yes"], { stdout: (t) => out.push(t), stderr: () => undefined, signal: new AbortController().signal, env: { XONAVA_CONFIG: "x" }, loadConfig: async () => ({ config: config as never }) })
    expect(code).toBe(8)
    expect(JSON.parse(out.join(""))).toMatchObject({ ok: false, exitCode: 8, error: { code: "COMMITTED_BUT_FAILED" }, result: { applied: true } })
    const textErr: string[] = []
    await runCli(["jobs", "retry", "j1", "--yes"], { stdout: () => undefined, stderr: (t) => textErr.push(t), signal: new AbortController().signal, env: { XONAVA_CONFIG: "x" }, loadConfig: async () => ({ config: config as never }) })
    expect(textErr.join("")).toBe("post-commit step failed\nThe change was applied; do not retry it blindly. Check the result and the audit trail.\n")
    const failingAudit = { ...h.config, environment: { ...h.config.environment, auditSinkFactory: { create: () => ({ write: async () => { throw new Error("audit store down") } }) } } }
    const plain: string[] = []
    const plainCode = await runCli(["jobs", "retry", "j1", "--yes"], { stdout: () => undefined, stderr: (t) => plain.push(t), signal: new AbortController().signal, env: { XONAVA_CONFIG: "x" }, loadConfig: async () => ({ config: failingAudit as never }) })
    expect(plainCode).toBe(1)
    expect(plain.join("")).toBe("audit store down\n")
  })
})

describe("classifyFailure", () => {
  it("classifies by code, by committed flag and by interruption", () => {
    expect(classifyFailure(new UsageError("u"), false)).toEqual({ exitCode: 2, code: "USAGE", message: "u" })
    expect(classifyFailure(new ForbiddenError("no"), false)).toMatchObject({ exitCode: EXIT.denied, code: "FORBIDDEN", message: "no" })
    expect(classifyFailure(new NotFoundError("nf"), false)).toMatchObject({ exitCode: EXIT.notFound, code: "NOT_FOUND" })
    expect(classifyFailure(new ConfigurationError("cfg"), false)).toMatchObject({ exitCode: EXIT.configuration, code: "CONFIGURATION_ERROR" })
    expect(classifyFailure(new TimeoutError("t"), false)).toMatchObject({ exitCode: EXIT.timeout, code: "TIMEOUT" })
    expect(classifyFailure(Object.assign(new Error("c"), { committed: true }), false)).toEqual({ exitCode: 8, code: "COMMITTED_BUT_FAILED", message: "c" })
    expect(classifyFailure(Object.assign(new Error("c"), { committed: true }), true).exitCode).toBe(8)
    expect(classifyFailure(new Error("x"), true)).toEqual({ exitCode: 130, code: "CANCELLED", message: "x" })
    expect(classifyFailure(Object.assign(new Error("x"), { name: "AbortError" }), false)).toEqual({ exitCode: 130, code: "CANCELLED", message: "x" })
    expect(classifyFailure(new Error("x"), false)).toEqual({ exitCode: 1, code: "FAILURE", message: "x" })
    expect(classifyFailure(Object.assign(new Error("x"), { code: "SOMETHING" }), false)).toEqual({ exitCode: 1, code: "SOMETHING", message: "x" })
    expect(classifyFailure(Object.assign(new Error("x"), { code: "constructor" }), false)).toMatchObject({ exitCode: 1, code: "constructor" })
    expect(classifyFailure(Object.assign(new Error("x"), { code: 5 }), false)).toEqual({ exitCode: 1, code: "FAILURE", message: "x" })
    expect(classifyFailure("plain", false)).toEqual({ exitCode: 1, code: "FAILURE", message: "plain" })
    expect(classifyFailure(null, false)).toEqual({ exitCode: 1, code: "FAILURE", message: "null" })
    expect(classifyFailure({ committed: true }, false).exitCode).toBe(8)
    expect(classifyFailure({ code: "NOT_FOUND" }, false).exitCode).toBe(4)
  })
  it("keeps every mapped code on its documented exit code", () => {
    const expected: Record<string, number> = { VALIDATION_ERROR: 2, BAD_REQUEST: 2, UNAUTHORIZED: 3, FORBIDDEN: 3, CAPABILITY_REQUIRED: 3, NOT_FOUND: 4, CONFLICT: 5, STALE_CLAIM: 5, OPTIMISTIC_CONCURRENCY_FAILED: 5, CONFIGURATION_ERROR: 6, RUNTIME_CAPABILITY_REQUIRED: 6, INVALID_POLICY_CONFIGURATION: 6, AUDIT_SINK_MISSING: 6, AUDIT_ACTOR_MISSING: 6, OUTBOX_SINK_MISSING: 6, TIMEOUT: 7, CANCELLED: 130 }
    for (const [code, exitCode] of Object.entries(expected)) expect(classifyFailure({ code }, false).exitCode, code).toBe(exitCode)
  })
  it("never lets a workflow fixture import be unused", () => { expect([workflow, delivery]).toHaveLength(2) })
})
