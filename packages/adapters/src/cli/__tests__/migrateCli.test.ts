import { describe, expect, it, vi } from "vitest"
import { defineOperationsConfig, type AdminSchemaPorts, type SchemaApplyResult, type SchemaStatusView } from "@xonava/core/admin"
import { harness, type Harness } from "../../../../core/src/admin/__tests__/adminFixtures"
import { EXIT, parseCommandLine, renderResult, runCli, UsageError, usage } from ".."

const ids = ["0001_a", "0002_b", "0003_c"]
const domains = [{ name: "base", selected: true, applied: true }, { name: "jobs", selected: true, applied: false }, { name: "cache", selected: false, applied: false }]
const view = (overrides: Partial<SchemaStatusView> = {}): SchemaStatusView => ({
  dialect: "postgres", state: "pending", migrations: ids.map((id, index) => ({ id, applied: index === 0 })), domains, pending: ["0002_b", "0003_c"], unknown: [], canApply: true, ...overrides,
})
const current = view({ state: "current", migrations: ids.map((id) => ({ id, applied: true })), pending: [], columns: { ok: true } })
const done: SchemaApplyResult = { applied: true, state: "current", migrations: ["0002_b", "0003_c"], remaining: [] }

function setup(options: { status?: SchemaStatusView; apply?: SchemaApplyResult; harness?: Parameters<typeof harness>[0] } = {}) {
  const h = harness(options.harness)
  const ports = { status: vi.fn(async () => options.status ?? view()), apply: vi.fn(async () => options.apply ?? done) } satisfies AdminSchemaPorts
  const config = defineOperationsConfig({ ...h.config, schema: ports })
  return { h, ports, config }
}

async function run(config: ReturnType<typeof setup>["config"], argv: string[], signal: AbortSignal = new AbortController().signal) {
  const out: string[] = []; const err: string[] = []
  const code = await runCli(argv, { stdout: (t) => out.push(t), stderr: (t) => err.push(t), signal, env: {}, loadConfig: async () => ({ config }) })
  return { code, out: out.join(""), err: err.join("") }
}

describe("parseCommandLine: migrate and doctor", () => {
  it("maps migrate status to the schema.status read", () => {
    expect(parseCommandLine(["--config", "c", "--json", "migrate", "status"])).toEqual({ kind: "run", globals: { config: "c", json: true, timeoutMs: undefined }, action: { action: "schema.status" } })
  })
  it("maps migrate apply to schema.apply and never confirms without --yes", () => {
    expect(parseCommandLine(["migrate", "apply"])).toMatchObject({ kind: "run", action: { action: "schema.apply", confirm: false } })
    expect(parseCommandLine(["migrate", "apply", "--yes"])).toMatchObject({ action: { action: "schema.apply", confirm: true } })
  })
  it("turns --dry-run into a status read that can apply nothing, whatever else is given", () => {
    for (const argv of [["migrate", "apply", "--dry-run"], ["migrate", "apply", "--dry-run", "--yes"], ["migrate", "apply", "--yes", "--dry-run"]]) {
      expect(parseCommandLine(argv), argv.join(" ")).toEqual({ kind: "run", globals: { config: undefined, json: false, timeoutMs: undefined }, action: { action: "schema.status" }, presentation: "dry-run" })
    }
  })
  it("parses doctor with the global flags only", () => {
    expect(parseCommandLine(["doctor", "--config", "c", "--timeout", "5s"])).toEqual({ kind: "doctor", globals: { config: "c", json: false, timeoutMs: 5000 } })
    expect(parseCommandLine(["doctor"], { XONAVA_CONFIG: "env.js" })).toMatchObject({ kind: "doctor", globals: { config: "env.js" } })
  })
  it.each([
    [["doctor", "now"]], [["doctor", "--yes"]], [["doctor", "--dry-run"]], [["doctor", "--limit", "1"]],
    [["migrate"]], [["migrate", "nope"]], [["migrate", "status", "--yes"]], [["migrate", "status", "--dry-run"]], [["migrate", "apply", "x"]], [["migrate", "apply", "--limit", "1"]],
  ])("refuses %j with a usage error", (argv) => { expect(() => parseCommandLine(argv)).toThrow(UsageError) })
  it("lists the commands and the flag in the usage text", () => {
    const text = usage()
    expect(text).toContain("migrate status")
    expect(text).toContain("migrate apply                Create the framework tables that are missing [confirm unless --dry-run]")
    expect(text).toContain("doctor")
    expect(text).toContain("--dry-run")
  })
})

describe("migrate status", () => {
  it("prints the migrations and exits 5 while some are pending, so a deploy can gate on it", async () => {
    const { config, ports } = setup()
    const r = await run(config, ["--config", "c", "migrate", "status"])
    expect(r.code).toBe(EXIT.notApplied)
    expect(r.out).toBe(["dialect: postgres", "state: pending", "domains: base (applied), jobs (missing), cache (not selected)", "migrations:", "  0001_a  applied", "  0002_b  pending", "  0003_c  pending", "run `xonava migrate apply --yes` to apply the pending migrations", ""].join("\n"))
    expect(r.err).toBe("")
    expect(ports.apply).not.toHaveBeenCalled()
  })
  it("exits 0 when every migration is applied", async () => {
    const r = await run(setup({ status: current }).config, ["--config", "c", "migrate", "status"])
    expect(r.code).toBe(EXIT.ok)
    expect(r.out).toContain("state: current")
    expect(r.out).toContain("columns: match the shipped schema")
  })
  it("says why a database cannot be applied to, and lists what it does not know", async () => {
    const ahead = view({ state: "ahead", unknown: ["0009_x"], canApply: false, reason: "newer framework schema" })
    const r = await run(setup({ status: ahead }).config, ["--config", "c", "migrate", "status"])
    expect(r.code).toBe(EXIT.notApplied)
    expect(r.out).toContain("unknown to this version: 0009_x")
    expect(r.out).toContain("apply is refused: newer framework schema")
  })
  it("reports a column mismatch", async () => {
    const r = await run(setup({ status: { ...current, columns: { ok: false, problem: "workflows.root_id missing" } } }).config, ["--config", "c", "migrate", "status"])
    expect(r.out).toContain("columns: differ from the shipped schema: workflows.root_id missing")
  })
  it("prints one JSON document with --json", async () => {
    const r = await run(setup({ status: current }).config, ["--config", "c", "--json", "migrate", "status"])
    expect(JSON.parse(r.out)).toEqual({ ok: true, action: "schema.status", exitCode: 0, result: current })
    expect(r.out.endsWith("\n")).toBe(true)
  })
  it("is denied by the application's authorizer, exit 3, and never reads the port", async () => {
    const { config, ports } = setup({ harness: { authorize: () => ({ allowed: false, reason: "no" }) } })
    const r = await run(config, ["--config", "c", "migrate", "status"])
    expect(r.code).toBe(EXIT.denied)
    expect(ports.status).not.toHaveBeenCalled()
  })
  it("is a configuration error (6) when the config has no schema migrator", async () => {
    const r = await run(harness().config, ["--config", "c", "migrate", "status"])
    expect(r.code).toBe(EXIT.configuration)
    expect(r.err).toContain("no schema migrator")
  })
})

describe("migrate apply", () => {
  it("is refused with exit 2 without --yes, and nothing runs", async () => {
    const { config, ports, h } = setup()
    const r = await run(config, ["--config", "c", "migrate", "apply"])
    expect(r.code).toBe(EXIT.usage)
    expect(r.err).toContain("confirmation")
    expect(ports.apply).not.toHaveBeenCalled()
    expect(h.audits).toEqual([])
  })
  it("applies with --yes, prints what it applied and audits it as an operator action", async () => {
    const { config, ports, h } = setup()
    const r = await run(config, ["--config", "c", "migrate", "apply", "--yes"])
    expect(r.code).toBe(EXIT.ok)
    expect(r.out).toBe("applied 2 migration(s): 0002_b, 0003_c\n")
    expect(ports.apply).toHaveBeenCalledTimes(1)
    expect(h.audits.map((audit) => audit.action)).toEqual(["admin.schema.apply"])
  })
  it("is a no-op, exit 0, on a current schema", async () => {
    const r = await run(setup({ apply: { applied: true, state: "current", migrations: [], remaining: [] } }).config, ["--config", "c", "migrate", "apply", "--yes"])
    expect(r.code).toBe(EXIT.ok)
    expect(r.out).toBe("nothing to apply: every framework migration is already applied\n")
  })
  it("--dry-run reports the plan from the status, applies nothing, needs no --yes and writes no audit record for a change", async () => {
    const { config, ports, h } = setup()
    const r = await run(config, ["--config", "c", "migrate", "apply", "--dry-run"])
    expect(r.code).toBe(EXIT.ok)
    expect(r.out).toContain("dry run: nothing is applied")
    expect(r.out).toContain("apply would run 2 migration(s) in this order: 0002_b, 0003_c")
    expect(ports.apply).not.toHaveBeenCalled()
    expect(h.audits.map((audit) => audit.action)).not.toContain("admin.schema.apply")
  })
  it("--dry-run says nothing would run on a current schema, and exits 5 when an apply would be refused", async () => {
    expect((await run(setup({ status: current }).config, ["--config", "c", "migrate", "apply", "--dry-run"])).out).toContain("apply would do nothing: every migration is applied")
    const refused = await run(setup({ status: view({ state: "ahead", unknown: ["0009_x"], canApply: false, reason: "newer framework schema" }) }).config, ["--config", "c", "migrate", "apply", "--dry-run"])
    expect(refused.code).toBe(EXIT.notApplied)
    expect(refused.out).toContain("apply would be refused: newer framework schema")
  })
  it("--dry-run says that a 0.14 database is adopted", async () => {
    const r = await run(setup({ status: view({ state: "adoptable", canApply: true, reason: "the schema of 0.14" }) }).config, ["--config", "c", "migrate", "apply", "--dry-run"])
    expect(r.out).toContain("apply would record the tables of 0.14 and run 0002_b, 0003_c\nnote: the schema of 0.14")
  })
  it("passes the selected domains on, for status, apply and the dry run", async () => {
    const { config, ports } = setup()
    await run(config, ["--config", "c", "migrate", "status", "--domains", "jobs"])
    await run(config, ["--config", "c", "migrate", "apply", "--domains", "jobs, cache", "--yes"])
    await run(config, ["--config", "c", "migrate", "apply", "--domains", "cache", "--dry-run"])
    expect(ports.status.mock.calls.map(([request]: unknown[]) => request)).toEqual([{ domains: ["jobs"] }, { domains: ["cache"] }])
    expect(ports.apply.mock.calls.map(([request]: unknown[]) => request)).toEqual([{ domains: ["jobs", "cache"] }])
  })
  it("says which domains an adoption recorded", async () => {
    const adopted: SchemaApplyResult = { applied: true, state: "current", migrations: [], remaining: [], adopted: ["base", "jobs"] }
    expect((await run(setup({ apply: adopted }).config, ["--config", "c", "migrate", "apply", "--yes"])).out).toBe("recorded the domains this database already held: base, jobs\n")
    expect((await run(setup({ apply: { ...adopted, migrations: ["quotas/0001_baseline"] } }).config, ["--config", "c", "migrate", "apply", "--yes"])).out).toBe("recorded the domains this database already held: base, jobs\napplied 1 migration(s): quotas/0001_baseline\n")
  })
  it("reports the failed migration and what was and was not applied, exit 1", async () => {
    const failed: SchemaApplyResult = { applied: false, reason: "MIGRATION_FAILED", state: "pending", migrations: ["0002_b"], remaining: ["0003_c", "0004_d"], failed: { id: "0003_c", message: "syntax error" } }
    const r = await run(setup({ apply: failed }).config, ["--config", "c", "migrate", "apply", "--yes"])
    expect(r.code).toBe(EXIT.failure)
    expect(r.err).toBe(["migration 0003_c failed: syntax error", "the run stopped there; later migrations were not tried", "applied before the stop: 0002_b", "not applied: 0003_c, 0004_d", ""].join("\n"))
  })
  it.each([
    ["SCHEMA_LOCKED", undefined, "another apply is running"], ["SCHEMA_OUTDATED", "run 0.14 first", "not applied (SCHEMA_OUTDATED): run 0.14 first"],
  ])("exits 5 and explains a refusal (%s)", async (reason, explanation, text) => {
    const r = await run(setup({ apply: { applied: false, reason, ...(explanation === undefined ? {} : { explanation }), migrations: [], remaining: ["0002_b"] } }).config, ["--config", "c", "migrate", "apply", "--yes"])
    expect(r.code).toBe(EXIT.notApplied)
    expect(r.err).toContain(text)
    expect(r.err).toContain("not applied: 0002_b")
  })
  it("maps an interrupted or timed-out run to its exit codes", async () => {
    expect((await run(setup({ apply: { applied: false, reason: "ABORTED", migrations: ["0002_b"], remaining: ["0003_c"] } }).config, ["--config", "c", "migrate", "apply", "--yes"])).code).toBe(EXIT.interrupted)
    expect((await run(setup({ apply: { applied: false, reason: "DEADLINE", migrations: [], remaining: ["0002_b"] } }).config, ["--config", "c", "migrate", "apply", "--yes"])).code).toBe(EXIT.timeout)
  })
  it("is denied, exit 3, when the policy does not allow the operator to change the schema, and the port is never called", async () => {
    const { config, ports } = setup({ harness: { authorize: () => ({ allowed: false, reason: "read only operator" }) } })
    const r = await run(config, ["--config", "c", "migrate", "apply", "--yes"])
    expect(r.code).toBe(EXIT.denied)
    expect(ports.apply).not.toHaveBeenCalled()
  })
  it("never applies without an audit sink: exit 6, nothing changed", async () => {
    const { config, ports } = setup({ harness: { auditSink: false } })
    const r = await run(config, ["--config", "c", "migrate", "apply", "--yes"])
    expect(r.code).toBe(EXIT.configuration)
    expect(ports.apply).not.toHaveBeenCalled()
  })
  it("prints the apply result as JSON", async () => {
    const r = await run(setup().config, ["--config", "c", "--json", "migrate", "apply", "--yes"])
    expect(JSON.parse(r.out)).toEqual({ ok: true, action: "schema.apply", exitCode: 0, result: done })
  })
})

describe("renderResult for schema actions", () => {
  it("renders a column-aligned migration list", () => {
    expect(renderResult("schema.status", view({ migrations: [{ id: "0001_a", applied: true }, { id: "0010_long_name", applied: false }] }))).toContain("  0001_a          applied\n  0010_long_name  pending")
  })
})
