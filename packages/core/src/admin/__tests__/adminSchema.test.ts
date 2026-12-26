import { describe, expect, it, vi } from "vitest"
import { ConfigurationError, ForbiddenError, ValidationError } from "../../domain"
import { createAdminRunner, defineOperationsConfig, type AdminSchemaPorts, type SchemaApplyResult, type SchemaStatusView } from ".."
import { allowAll, harness, type Harness } from "./adminFixtures"

const status = (overrides: Partial<SchemaStatusView> = {}): SchemaStatusView => ({
  dialect: "postgres", state: "pending", domains: [{ name: "base", selected: true, applied: true }], migrations: [{ id: "0001_a", applied: true }, { id: "0002_b", applied: false }], pending: ["0002_b"], unknown: [], canApply: true, ...overrides,
})
const applied: SchemaApplyResult = { applied: true, state: "current", migrations: ["0002_b"], remaining: [] }

function withSchema(h: Harness, schema?: Partial<AdminSchemaPorts>) {
  const ports = { status: vi.fn(async () => status()), apply: vi.fn(async () => applied), ...schema } as AdminSchemaPorts & { status: ReturnType<typeof vi.fn>; apply: ReturnType<typeof vi.fn> }
  return { ports, config: defineOperationsConfig({ ...h.config, schema: ports }) }
}

describe("schema.status", () => {
  it("is an authorized read: the application's authorizer decides, the port is read, the result is the port's", async () => {
    const h = harness()
    const { ports, config } = withSchema(h)
    const seen: string[] = []
    const guarded = defineOperationsConfig({ ...config, authorize: (args) => { seen.push(args.action.action); return allowAll(args) } })
    const result = await createAdminRunner(guarded).run({ action: "schema.status" })
    expect(result).toEqual(status())
    expect(seen).toEqual(["schema.status"])
    expect(ports.status).toHaveBeenCalledTimes(1)
    expect(ports.apply).not.toHaveBeenCalled()
  })

  it("never reaches the port when the authorizer denies it", async () => {
    const h = harness({ authorize: () => ({ allowed: false, reason: "no" }) })
    const { ports, config } = withSchema(h)
    await expect(createAdminRunner(config).run({ action: "schema.status" })).rejects.toBeInstanceOf(ForbiddenError)
    expect(ports.status).not.toHaveBeenCalled()
  })

  it("refuses an extra field and runs without a schema migrator only as a configuration error", async () => {
    const h = harness()
    const { config } = withSchema(h)
    await expect(createAdminRunner(config).run({ action: "schema.status", confirm: true })).rejects.toBeInstanceOf(ValidationError)
    await expect(createAdminRunner(h.config).run({ action: "schema.status" })).rejects.toThrow(/exposes no schema migrator/)
  })
})

describe("schema.apply", () => {
  it("needs explicit confirmation before anything runs", async () => {
    const h = harness()
    const { ports, config } = withSchema(h)
    for (const confirm of [undefined, false, "true", 1]) await expect(createAdminRunner(config).run({ action: "schema.apply", ...(confirm === undefined ? {} : { confirm }) })).rejects.toBeInstanceOf(ValidationError)
    expect(ports.apply).not.toHaveBeenCalled()
  })

  it("is a mutation: an allow without a mutation plan fails closed and the migrator is never called", async () => {
    const h = harness({ authorize: () => ({ allowed: true }) })
    const { ports, config } = withSchema(h)
    await expect(createAdminRunner(config).run({ action: "schema.apply", confirm: true })).rejects.toThrow()
    expect(ports.apply).not.toHaveBeenCalled()
  })

  it("applies, and writes an audit record that names the action, the resource and the result", async () => {
    const h = harness()
    const { ports, config } = withSchema(h)
    expect(await createAdminRunner(config).run({ action: "schema.apply", confirm: true })).toEqual(applied)
    expect(ports.apply).toHaveBeenCalledTimes(1)
    expect(h.audits).toHaveLength(1)
    expect(h.audits[0]).toMatchObject({ action: "admin.schema.apply", resourceType: "framework-schema", resourceId: "framework-schema", newValue: applied })
  })

  it("refuses a command that has no audit sink: it never changes the schema unaudited", async () => {
    const h = harness({ auditSink: false })
    const { ports, config } = withSchema(h)
    await expect(createAdminRunner(config).run({ action: "schema.apply", confirm: true })).rejects.toThrow()
    expect(ports.apply).not.toHaveBeenCalled()
  })

  it("audits a failed migration as a result: the failure is reported, not thrown", async () => {
    const failed: SchemaApplyResult = { applied: false, reason: "MIGRATION_FAILED", state: "pending", migrations: [], remaining: ["0002_b"], failed: { id: "0002_b", message: "boom" } }
    const h = harness()
    const { config } = withSchema(h, { apply: async () => failed })
    expect(await createAdminRunner(config).run({ action: "schema.apply", confirm: true })).toEqual(failed)
    expect(h.audits[0]).toMatchObject({ action: "admin.schema.apply", newValue: failed })
  })

  it("runs on a provider without interactive transactions: the audit record is the batch's only item", async () => {
    const h = harness({ semantic: true })
    const { ports, config } = withSchema(h)
    expect(await createAdminRunner(config).run({ action: "schema.apply", confirm: true })).toEqual(applied)
    expect(ports.apply).toHaveBeenCalledTimes(1)
    const batches = (h.persistence as unknown as { received: { kind: string; record?: { action: string } }[][] }).received
    expect(batches.map((batch) => batch.map((command) => command.kind))).toEqual([["audit"]])
    expect(batches[0]![0]!.record).toMatchObject({ action: "admin.schema.apply", resourceType: "framework-schema" })
  })

  it("does not call the port when the run is already cancelled", async () => {
    const h = harness()
    const { ports, config } = withSchema(h)
    const controller = new AbortController()
    controller.abort()
    await expect(createAdminRunner(config).run({ action: "schema.apply", confirm: true }, { signal: controller.signal })).rejects.toThrow()
    expect(ports.apply).not.toHaveBeenCalled()
  })
})

describe("operations config schema port", () => {
  it("requires status and apply", () => {
    const h = harness()
    for (const schema of [{}, { status: async () => status() }, { apply: async () => applied }, null, "x"]) expect(() => defineOperationsConfig({ ...h.config, schema: schema as never })).toThrow(ConfigurationError)
    expect(() => defineOperationsConfig({ ...h.config, schema: { status: async () => status(), apply: async () => applied } })).not.toThrow()
  })
})

describe("the domains of a schema action", () => {
  it("reach the port as the request, before the call's io, and only when they were given", async () => {
    const h = harness()
    const { ports, config } = withSchema(h)
    const runner = createAdminRunner(config)
    await runner.run({ action: "schema.status" })
    await runner.run({ action: "schema.status", domains: ["jobs"] })
    await runner.run({ action: "schema.apply", domains: ["jobs", "legal-holds"], confirm: true })
    expect(ports.status.mock.calls.map(([request]) => request)).toEqual([{}, { domains: ["jobs"] }])
    expect(ports.apply.mock.calls.map(([request]) => request)).toEqual([{ domains: ["jobs", "legal-holds"] }])
  })

  it("are a list of 1 to 100 names", async () => {
    const { ports, config } = withSchema(harness())
    const run = (domains: unknown) => createAdminRunner(config).run({ action: "schema.status", domains })
    for (const domains of ["jobs", [], [""], ["Jobs"], ["jobs;"], ["-a"], [1], ["a".repeat(65)], Array.from({ length: 101 }, () => "jobs"), null]) await expect(run(domains), JSON.stringify(domains)).rejects.toBeInstanceOf(ValidationError)
    expect(ports.status).not.toHaveBeenCalled()
    await expect(run(["a".repeat(64), ...Array.from({ length: 99 }, () => "jobs")])).resolves.toBeDefined()
  })
})
