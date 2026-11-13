import { describe, expect, it } from "vitest"
import { ConfigurationError } from "../../domain/errors"
import type { DatasourceDefinition, FrameworkDefinition } from "../definition"
import { FrameworkDefinitionRegistry } from "../definitionRegistry"
import { compileFramework } from "../compiler"
import { FRAMEWORK_SCHEMA_VERSION_CHECK_KEY, type FrameworkStartupCheck } from "../readiness"
import { FrameworkRuntimeRegistry } from "../runtimeRegistry"

const datasource = (key: string): DatasourceDefinition => ({ kind: "datasource", key, definitionVersion: 1, adapter: "@xonava/adapters/drizzle-pg", capabilities: [] })
const entity = (key: string, extra: Partial<FrameworkDefinition> = {}): FrameworkDefinition => ({ kind: "entity", key, definitionVersion: 1, ...extra })

function compiled(...definitions: FrameworkDefinition[]) {
  const registry = new FrameworkDefinitionRegistry()
  for (const definition of definitions) registry.register(definition)
  const plan = compileFramework(registry, { frameworkVersion: "0.4.0", sourceRevision: "test", compiledAt: "2026-11-13T00:00:00.000Z" })
  return { registry, plan, runtime: new FrameworkRuntimeRegistry(plan, registry) }
}

const persistent = () => compiled(datasource("primary"), entity("orders", { datasourceKey: "primary" }))
const passing = (log: string[] = []): FrameworkStartupCheck => ({ key: FRAMEWORK_SCHEMA_VERSION_CHECK_KEY, check: async () => { log.push("schema") } })
const failure = (promise: Promise<unknown>) => promise.then(() => { throw new Error("expected a rejection") }, (caught: unknown) => caught as Error)
const FRAMEWORK_SCHEMA_VERSION_REQUIREMENT = { key: "framework-schema-version", description: "framework schema version check passed (run by readyAfterStartupChecks)" }
const MISSING = "framework readiness requirements missing: framework-schema-version"
const CLAIMED = "readiness framework-schema-version is satisfied only by a passed startup check; pass the adapter's framework schema check to readyAfterStartupChecks"

describe("framework schema version readiness requirement", () => {
  it("is added once to a plan that declares a datasource, after the definitions' own requirements", () => {
    const { plan } = compiled(
      datasource("primary"), datasource("reporting"),
      entity("orders", { datasourceKey: "primary", readiness: [{ key: "database", description: "database reachable" }] }),
      entity("reports", { datasourceKey: "reporting" }),
    )
    expect(plan.readiness.requirements).toEqual([{ key: "database", description: "database reachable" }, FRAMEWORK_SCHEMA_VERSION_REQUIREMENT])
    expect(Object.isFrozen(plan.readiness.requirements.at(-1))).toBe(true)
    expect(compiled(datasource("only")).plan.readiness.requirements).toEqual([FRAMEWORK_SCHEMA_VERSION_REQUIREMENT])
  })

  it("is absent from a plan without a datasource", () => {
    expect(compiled().plan.readiness.requirements).toEqual([])
    expect(compiled(entity("orders", { readiness: [{ key: "cache", description: "cache" }] }), { kind: "workflow", key: "w", definitionVersion: 1 }).plan.readiness.requirements).toEqual([{ key: "cache", description: "cache" }])
  })

  it("cannot be declared by a definition, with or without a datasource", () => {
    const cases: FrameworkDefinition[][] = [
      [entity("orders", { readiness: [FRAMEWORK_SCHEMA_VERSION_REQUIREMENT] })],
      [datasource("primary"), entity("orders", { readiness: [{ key: "framework-schema-version", description: "mine" }] })],
    ]
    for (const definitions of cases) {
      const registry = new FrameworkDefinitionRegistry()
      for (const definition of definitions) registry.register(definition)
      expect(() => compileFramework(registry, { frameworkVersion: "0.4.0", sourceRevision: "test" })).toThrow(new ConfigurationError("readiness requirement framework-schema-version in entity:orders is reserved: the compiler adds it to every plan that declares a datasource"))
      expect(registry.state).toBe("OPEN")
    }
  })
})

describe("READY with the framework schema version requirement", () => {
  it("refuses ready() and a readyAfterStartupChecks without the check, staying SEALED", async () => {
    const { runtime, registry } = persistent()
    expect(() => runtime.ready()).toThrow(new ConfigurationError(MISSING))
    expect(await failure(runtime.readyAfterStartupChecks())).toEqual(new ConfigurationError(MISSING))
    expect(await failure(runtime.readyAfterStartupChecks({ satisfiedReadiness: new Set(["database"]), startupChecks: [{ key: "other", check: async () => undefined }] }))).toEqual(new ConfigurationError(MISSING))
    expect(registry.state).toBe("SEALED")
    expect(() => runtime.get("anything")).toThrow(/not READY/)
  })

  it("refuses the key claimed through satisfiedReadiness, before any check runs", async () => {
    const { runtime, registry } = persistent()
    expect(() => runtime.ready(new Set([FRAMEWORK_SCHEMA_VERSION_CHECK_KEY]))).toThrow(new ConfigurationError(CLAIMED))
    const log: string[] = []
    expect(await failure(runtime.readyAfterStartupChecks({ satisfiedReadiness: new Set([FRAMEWORK_SCHEMA_VERSION_CHECK_KEY]), startupChecks: [passing(log)] }))).toEqual(new ConfigurationError(CLAIMED))
    expect(log).toEqual([])
    expect(registry.state).toBe("SEALED")
    // The claim is refused even by a plan that does not require the check.
    expect(() => compiled().runtime.ready(new Set([FRAMEWORK_SCHEMA_VERSION_CHECK_KEY]))).toThrow(new ConfigurationError(CLAIMED))
  })

  it("becomes READY once the check passes", async () => {
    const { runtime, registry } = persistent()
    const log: string[] = []
    await runtime.readyAfterStartupChecks({ startupChecks: [passing(log)] })
    expect(log).toEqual(["schema"])
    expect(registry.state).toBe("READY")
  })

  it("stays SEALED when the check fails, and can retry once the schema is migrated", async () => {
    const { runtime, registry } = persistent()
    const behind = new ConfigurationError("PostgreSQL framework schema is missing reference migrations: 0006_schema_version (not recorded in public.xonava_schema_version)")
    expect(await failure(runtime.readyAfterStartupChecks({ startupChecks: [{ key: FRAMEWORK_SCHEMA_VERSION_CHECK_KEY, check: async () => { throw behind } }] }))).toBe(behind)
    expect(registry.state).toBe("SEALED")
    await runtime.readyAfterStartupChecks({ startupChecks: [passing()] })
    expect(registry.state).toBe("READY")
  })

  it("still requires the plan's ports and other readiness after the check passes", async () => {
    const { runtime, registry } = compiled(datasource("primary"), entity("orders", { datasourceKey: "primary", requiredPorts: [{ key: "clock", capability: "clock" }], readiness: [{ key: "database", description: "database reachable" }] }))
    expect(await failure(runtime.readyAfterStartupChecks({ satisfiedReadiness: new Set(["database"]), startupChecks: [passing()] }))).toEqual(new ConfigurationError("missing runtime binding clock"))
    runtime.bind("clock", {})
    expect(await failure(runtime.readyAfterStartupChecks({ startupChecks: [passing()] }))).toEqual(new ConfigurationError("framework readiness requirements missing: database"))
    expect(registry.state).toBe("SEALED")
    await runtime.readyAfterStartupChecks({ satisfiedReadiness: new Set(["database"]), startupChecks: [passing()] })
    expect(registry.state).toBe("READY")
  })

  it("lets a plan without a datasource become READY without the check", async () => {
    const plain = compiled(entity("orders"))
    plain.runtime.ready()
    expect(plain.registry.state).toBe("READY")
    const checked = compiled(entity("orders"))
    await checked.runtime.readyAfterStartupChecks({ startupChecks: [passing()] })
    expect(checked.registry.state).toBe("READY")
  })
})
