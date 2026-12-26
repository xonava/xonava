import { describe, expect, it, vi } from "vitest"
import type { AdminResult, OperationsConfig, SchemaStatusView } from "@xonava/core/admin"
import { EXIT, renderDoctor, runCli, runDoctor, type DoctorProject } from ".."
import { configFailureReport, summarize } from "../doctor"

const view = (overrides: Partial<SchemaStatusView> = {}): SchemaStatusView => ({ dialect: "postgres", state: "current", migrations: [{ id: "0001_a", applied: true }], domains: [{ name: "base", selected: true, applied: true }], pending: [], unknown: [], canApply: true, ...overrides })
const caps = { interactiveTransactions: true, atomicBatch: false, durableCodecs: true, execution: { "transaction.savepoint": { status: "proven" } } }

function config(options: { audit?: boolean; schema?: boolean; capabilities?: Record<string, unknown>; outboxSink?: boolean; jobs?: unknown; workflows?: unknown; outbox?: unknown } = {}): OperationsConfig {
  return {
    environment: {
      persistence: { dialect: "postgres", capabilities: options.capabilities ?? caps },
      ...(options.audit === false ? {} : { auditSinkFactory: {} }),
      ...(options.outboxSink === true ? { outboxSinkFactory: {} } : {}),
    },
    ...(options.schema === false ? {} : { schema: { status: vi.fn(), apply: vi.fn() } }),
    ...(options.jobs === undefined ? {} : { jobs: options.jobs }),
    ...(options.workflows === undefined ? {} : { workflows: options.workflows }),
    ...(options.outbox === undefined ? {} : { outbox: options.outbox }),
  } as unknown as OperationsConfig
}
const ok = (v: SchemaStatusView = view()) => async (): Promise<AdminResult> => v
const binding = (ports: object) => ({ bind: () => ports })
const byId = (report: Awaited<ReturnType<typeof runDoctor>>, id: string) => report.checks.find((c) => c.id === id)!

describe("doctor checks", () => {
  it("passes a healthy project and every check names what it looked at", async () => {
    const report = await runDoctor({ config: config(), project: {}, status: ok() })
    expect(report.failed).toBe(0)
    expect(byId(report, "database").status).toBe("pass")
    expect(byId(report, "schema")).toMatchObject({ status: "pass", detail: "all 1 migrations are recorded" })
    expect(byId(report, "audit").status).toBe("pass")
    expect(byId(report, "capabilities").status).toBe("skip")
    expect(byId(report, "read-sources").status).toBe("skip")
    expect(byId(report, "features").status).toBe("skip")
  })
  it("fails the database check with a fix when the status cannot be read, and skips the schema check", async () => {
    const report = await runDoctor({ config: config(), project: {}, status: async () => { throw new Error("connect ECONNREFUSED 127.0.0.1:5432\nstack") } })
    expect(byId(report, "database")).toMatchObject({ status: "fail", detail: "the schema status could not be read: connect ECONNREFUSED 127.0.0.1:5432" })
    expect(byId(report, "database").fix).toContain("credentials")
    expect(byId(report, "schema").status).toBe("skip")
  })
  it("says so when the operator is not allowed to read the status", async () => {
    const forbidden = Object.assign(new Error("nope"), { code: "FORBIDDEN" })
    const report = await runDoctor({ config: config(), project: {}, status: async () => { throw forbidden } })
    expect(byId(report, "database").detail).toContain("not allowed to read the schema status")
    expect(byId(report, "database").fix).toContain("authorize")
  })
  it("rethrows when the run was cancelled, so an interrupt is not a failed check", async () => {
    const controller = new AbortController(); controller.abort()
    await expect(runDoctor({ config: config(), project: {}, signal: controller.signal, status: async () => { throw new Error("aborted") } })).rejects.toThrow("aborted")
  })
  it("fails without a schema migrator", async () => {
    const report = await runDoctor({ config: config({ schema: false }), project: {}, status: ok() })
    expect(byId(report, "database").status).toBe("fail")
    expect(byId(report, "database").fix).toContain("createPgSchemaMigrator")
  })
  it("fails on something that is not a status", async () => {
    const report = await runDoctor({ config: config(), project: {}, status: async () => ({ rows: [] }) as never })
    expect(byId(report, "database").detail).toContain("not a status")
  })
  it.each([
    ["pending", { state: "pending", pending: ["0002_b"], migrations: [{ id: "0001_a", applied: true }, { id: "0002_b", applied: false }] }, "missing: 0002_b", "migrate apply --yes"],
    ["uninitialised", { state: "uninitialised", pending: ["0001_a"] }, "uninitialised", "create the framework schema"],
    ["ahead", { state: "ahead", unknown: ["0009_x"], canApply: false }, "unknown to this version: 0009_x", "Upgrade @xonava/adapters"],
    ["unversioned", { state: "unversioned", reason: "record them" }, "unversioned", "record them"],
    ["inconsistent", { state: "inconsistent", reason: "out of order" }, "inconsistent", "out of order"],
  ] as const)("fails the schema check when the state is %s and gives the fix", async (_name, overrides, detail, fix) => {
    const report = await runDoctor({ config: config(), project: {}, status: ok(view(overrides as never)) })
    expect(byId(report, "schema").status).toBe("fail")
    expect(byId(report, "schema").detail).toContain(detail)
    expect(byId(report, "schema").fix).toContain(fix)
  })
  it("fails a current schema whose columns drifted", async () => {
    const report = await runDoctor({ config: config(), project: {}, status: ok(view({ columns: { ok: false, problem: "workflows.root_id missing" } })) })
    expect(byId(report, "schema").detail).toContain("workflows.root_id missing")
  })
  it("fails when no audit sink exists, because apply and every change would be refused", async () => {
    const report = await runDoctor({ config: config({ audit: false }), project: {}, status: ok() })
    expect(byId(report, "audit")).toMatchObject({ status: "fail" })
    expect(byId(report, "audit").fix).toContain("auditSinkFactory")
  })

  describe("capabilities", () => {
    const codecEntity: DoctorProject = { entities: [{ name: "Doc", fields: { body: { durableCodec: "json" }, title: {} } }] }
    it("fails an entity with durable codec fields on a provider without durableCodecs", async () => {
      const report = await runDoctor({ config: config({ capabilities: { ...caps, durableCodecs: false } }), project: codecEntity, status: ok() })
      expect(byId(report, "capabilities").status).toBe("fail")
      expect(byId(report, "capabilities").detail).toContain("entity Doc has durable codec fields (body)")
    })
    it("passes it when the provider declares durableCodecs", async () => {
      expect(byId(await runDoctor({ config: config(), project: codecEntity, status: ok() }), "capabilities")).toMatchObject({ status: "pass", detail: "1 entity and 0 operations checked against the postgres provider" })
    })
    it("fails an atomic-batch operation on a provider without atomic batches", async () => {
      const project: DoctorProject = { operations: [{ key: "a.b", definition: { atomicity: { kind: "atomic-batch" } } }] }
      expect(byId(await runDoctor({ config: config(), project, status: ok() }), "capabilities").detail).toContain("operation a.b is an atomic batch")
      expect(byId(await runDoctor({ config: config({ capabilities: { ...caps, atomicBatch: true } }), project, status: ok() }), "capabilities").status).toBe("pass")
    })
    it("fails a required transaction without interactive transactions unless an atomic-batch fallback exists", async () => {
      const noTx = { ...caps, interactiveTransactions: false, atomicBatch: true }
      const required = { kind: "standard", mode: "required" }
      const bad = await runDoctor({ config: config({ capabilities: noTx }), project: { operations: [{ key: "x", definition: { atomicity: required } }] }, status: ok() })
      expect(byId(bad, "capabilities").detail).toContain("no usable atomic-batch fallback")
      const good = await runDoctor({ config: config({ capabilities: noTx }), project: { operations: [{ key: "x", definition: { atomicity: required, atomicBatch: {} } }] }, status: ok() })
      expect(byId(good, "capabilities").status).toBe("pass")
    })
    it("fails savepoints that the provider does not prove", async () => {
      const project: DoctorProject = { operations: [{ key: "sp", definition: { atomicity: { kind: "standard", mode: "required", savepoints: true } } }] }
      const bad = await runDoctor({ config: config({ capabilities: { ...caps, execution: { "transaction.savepoint": { status: "unsupported" } } } }), project, status: ok() })
      expect(byId(bad, "capabilities").detail).toContain("does not prove transaction.savepoint")
      expect(byId(await runDoctor({ config: config(), project, status: ok() }), "capabilities").status).toBe("pass")
    })
    it("lists every problem as its own failed check", async () => {
      const project: DoctorProject = { entities: [{ name: "A", fields: { x: { durableCodec: "j" } } }, { name: "B", fields: { y: { durableCodec: "j" } } }] }
      const report = await runDoctor({ config: config({ capabilities: { ...caps, durableCodecs: false } }), project, status: ok() })
      expect(report.checks.filter((c) => c.id.startsWith("capabilities")).map((c) => c.id)).toEqual(["capabilities", "capabilities.2"])
      expect(report.checks.filter((c) => c.status === "fail").every((c) => (c.fix ?? "").length > 0)).toBe(true)
    })
  })

  describe("read sources", () => {
    const entities: DoctorProject["entities"] = [{ name: "Doc", readConsistency: { list: { allow: ["primary", "bounded-stale"] } } }]
    const source = (readConsistency: string[]) => ({ source: "s", capabilities: { readConsistency } as never })
    it("skips without policies or without sources", async () => {
      expect(byId(await runDoctor({ config: config(), project: {}, status: ok() }), "read-sources").status).toBe("skip")
      expect(byId(await runDoctor({ config: config(), project: { entities }, status: ok() }), "read-sources").status).toBe("skip")
    })
    it("fails a class no source proves and passes when one does", async () => {
      const bad = await runDoctor({ config: config(), project: { entities, readSources: [source(["primary"])] }, status: ok() })
      expect(byId(bad, "read-sources")).toMatchObject({ status: "fail", detail: "no configured read source proves: Doc.list allows bounded-stale" })
      const good = await runDoctor({ config: config(), project: { entities, readSources: [source(["primary"]), source(["bounded-stale"])] }, status: ok() })
      expect(byId(good, "read-sources").status).toBe("pass")
    })
  })

  describe("features", () => {
    it("fails every declared feature whose port is missing, with the fix naming it", async () => {
      const report = await runDoctor({ config: config(), project: { features: { jobs: true, workflows: true, outbox: true } }, status: ok() })
      const details = report.checks.filter((c) => c.id.startsWith("features")).map((c) => c.detail).join("\n")
      expect(details).toContain("jobs are declared but the operations config has no `jobs` ports")
      expect(details).toContain("workflows are declared")
      expect(details).toContain("the outbox are declared")
      expect(details).toContain("outboxSinkFactory")
    })
    it("passes when the ports exist", async () => {
      const cfg = config({ jobs: binding({}), workflows: binding({ store: {} }), outbox: binding({}), outboxSink: true })
      expect(byId(await runDoctor({ config: cfg, project: { features: { jobs: true, workflows: true, outbox: true } }, status: ok() }), "features")).toMatchObject({ status: "pass", detail: "jobs, workflows, outbox wired" })
    })
    it("fails child workflows on a store that cannot list children", async () => {
      const report = await runDoctor({ config: config({ workflows: binding({ store: {} }) }), project: { features: { childWorkflows: true } }, status: ok() })
      expect(byId(report, "features").detail).toContain("workflow store does not support them")
    })
    it("reports a port binding that throws", async () => {
      const cfg = config({ jobs: { bind: () => { throw new Error("bad binding") } } })
      expect(byId(await runDoctor({ config: cfg, project: { features: { jobs: true } }, status: ok() }), "features").detail).toContain("the jobs ports cannot be built: bad binding")
    })
    it("fails an operation that requires the outbox without an outbox sink", async () => {
      const project: DoctorProject = { operations: [{ key: "o", definition: { outbox: { required: true } } }] }
      expect(byId(await runDoctor({ config: config(), project, status: ok() }), "features").detail).toContain("operation o requires the outbox")
    })
    it("skips when the project declares nothing that needs an adapter", async () => {
      expect(byId(await runDoctor({ config: config(), project: { features: {} }, status: ok() }), "features").status).toBe("skip")
    })
  })

  it("is read-only: it never calls apply, and reads the schema once", async () => {
    const cfg = config()
    const status = vi.fn(ok())
    await runDoctor({ config: cfg, project: { features: { jobs: true } }, status })
    expect(status).toHaveBeenCalledTimes(1)
    expect(cfg.schema!.apply).not.toHaveBeenCalled()
  })
})

describe("doctor report", () => {
  it("counts and renders pass, fail and skip with the fix under each failure", () => {
    const report = summarize([
      { id: "a", title: "A", status: "pass", detail: "fine" },
      { id: "b", title: "B", status: "fail", detail: "broken", fix: "mend it" },
      { id: "c", title: "C", status: "skip", detail: "nothing" },
    ])
    expect(report).toMatchObject({ passed: 1, failed: 1, skipped: 1 })
    expect(renderDoctor(report)).toBe(["xonava doctor", "  PASS  A: fine", "  FAIL  B: broken", "        fix: mend it", "  SKIP  C: nothing", "1 passed, 1 failed, 1 skipped"].join("\n"))
  })
  it("turns a config that cannot load into a failed first check", () => {
    const report = configFailureReport(new Error("Cannot find module './x.js'\n at ..."))
    expect(report.checks[0]).toMatchObject({ id: "config", status: "fail", detail: "Cannot find module './x.js'" })
    expect(report.checks.slice(1).map((c) => c.status)).toEqual(["skip", "skip"])
  })
})

describe("xonava doctor through the CLI", () => {
  const run = async (argv: string[], loadConfig: () => Promise<never>, signal = new AbortController().signal) => {
    const out: string[] = []; const err: string[] = []
    const code = await runCli(argv, { stdout: (t) => out.push(t), stderr: (t) => err.push(t), signal, env: {}, loadConfig })
    return { code, out: out.join(""), err: err.join("") }
  }
  it("exits 6 with a failed config check when the module cannot be loaded, and prints on stdout", async () => {
    const r = await run(["--config", "c", "doctor"], async () => { throw new Error("boom") })
    expect(r.code).toBe(EXIT.configuration)
    expect(r.out).toContain("FAIL  Operations config is valid: boom")
    expect(r.err).toBe("")
  })
  it("prints the report as JSON with --json", async () => {
    const r = await run(["--config", "c", "--json", "doctor"], async () => { throw new Error("boom") })
    const doc = JSON.parse(r.out)
    expect(doc).toMatchObject({ ok: false, action: "doctor", exitCode: 6, result: { failed: 1 } })
  })
  it("rejects doctor without a config", async () => {
    expect((await run(["doctor"], async () => { throw new Error("unused") })).code).toBe(EXIT.usage)
  })
  it("treats an interrupt as an interrupt, not a failed check", async () => {
    const controller = new AbortController(); controller.abort()
    const r = await run(["--config", "c", "doctor"], async () => { throw new Error("boom") }, controller.signal)
    expect(r.code).toBe(EXIT.interrupted)
  })
})
