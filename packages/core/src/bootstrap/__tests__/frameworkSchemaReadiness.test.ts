import { describe, expect, it } from "vitest"
import { ConfigurationError } from "../../domain/errors"
import type { DatasourceDefinition, FrameworkDefinition } from "../definition"
import { FrameworkDefinitionRegistry } from "../definitionRegistry"
import { compileFramework } from "../compiler"
import { FRAMEWORK_IDEMPOTENCY_SCOPES_CHECK_KEY, FRAMEWORK_SCHEMA_VERSION_CHECK_KEY, frameworkIdempotencyScopesCheckKey, frameworkSchemaCheckKey, isFrameworkIdempotencyScopesCheckKey, isFrameworkSchemaCheckKey, type FrameworkStartupCheck } from "../readiness"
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
const twoDatasources = () => compiled(datasource("primary"), datasource("reporting"), entity("orders", { datasourceKey: "primary" }), entity("reports", { datasourceKey: "reporting" }))
const passing = (log: string[] = []): FrameworkStartupCheck => ({ key: frameworkSchemaCheckKey("primary"), check: async () => { log.push("schema") } })
const scopes = (key = "primary"): FrameworkStartupCheck => ({ key: frameworkIdempotencyScopesCheckKey(key), check: async () => undefined })
const failure = (promise: Promise<unknown>) => promise.then(() => { throw new Error("expected a rejection") }, (caught: unknown) => caught as Error)
const requirementFor = (key: string) => ({ key: `framework-schema-version:${key}`, description: `framework schema version check passed for datasource ${key} (run by readyAfterStartupChecks)` })
const scopesRequirementFor = (key: string) => ({ key: `framework-idempotency-scopes:${key}`, description: `no legacy tenant: idempotency scope rows remain for datasource ${key} (run by readyAfterStartupChecks)` })
const FRAMEWORK_SCHEMA_VERSION_REQUIREMENT = requirementFor("primary")
const unmet = (keys: string) => `Framework is not ready: readiness requirements are unmet (${keys}). Fix: run the startup checks for these requirements and pass them to readyAfterStartupChecks.`
const MISSING = unmet("framework-schema-version:primary, framework-idempotency-scopes:primary")
const CLAIMED = "readiness framework-schema-version cannot be asserted by name: only a passed startup check satisfies it. Fix: pass the adapter's framework schema check to readyAfterStartupChecks."
const claimed = (key: string) => `readiness ${key} cannot be asserted by name: only a passed startup check satisfies it. Fix: pass the adapter's framework schema check to readyAfterStartupChecks.`
const forDatasource = (key: string, log: string[] = []): FrameworkStartupCheck => ({ key: frameworkSchemaCheckKey(key), check: async () => { log.push(key) } })

describe("framework schema version readiness requirement", () => {
  it("is added once per datasource, after the definitions' own requirements", () => {
    const { plan } = compiled(
      datasource("primary"), datasource("reporting"),
      entity("orders", { datasourceKey: "primary", readiness: [{ key: "database", description: "database reachable" }] }),
      entity("reports", { datasourceKey: "reporting" }),
    )
    expect(plan.readiness.requirements).toEqual([{ key: "database", description: "database reachable" }, requirementFor("primary"), scopesRequirementFor("primary"), requirementFor("reporting"), scopesRequirementFor("reporting")])
    expect(Object.isFrozen(plan.readiness.requirements.at(-1))).toBe(true)
    expect(compiled(datasource("only")).plan.readiness.requirements).toEqual([requirementFor("only"), scopesRequirementFor("only")])
  })

  it("is absent from a plan without a datasource", () => {
    expect(compiled().plan.readiness.requirements).toEqual([])
    expect(compiled(entity("orders", { readiness: [{ key: "cache", description: "cache" }] }), { kind: "workflow", key: "w", definitionVersion: 1 }).plan.readiness.requirements).toEqual([{ key: "cache", description: "cache" }])
  })

  it("cannot be declared by a definition, with or without a datasource", () => {
    const cases: FrameworkDefinition[][] = [
      [entity("orders", { readiness: [{ key: "framework-schema-version", description: "mine" }] })],
      [datasource("primary"), entity("orders", { readiness: [FRAMEWORK_SCHEMA_VERSION_REQUIREMENT] })],
    ]
    for (const definitions of cases) {
      const registry = new FrameworkDefinitionRegistry()
      for (const definition of definitions) registry.register(definition)
      expect(() => compileFramework(registry, { frameworkVersion: "0.4.0", sourceRevision: "test" })).toThrow(expect.objectContaining({ code: "CONFIGURATION_ERROR", message: expect.stringContaining(`readiness requirement ${definitions.at(-1)!.readiness![0]!.key} in entity:orders is reserved: the compiler adds it to every plan that declares a datasource`) }))
      expect(registry.state).toBe("OPEN")
    }
  })
})

describe("READY with the framework schema version requirement", () => {
  it("refuses ready() and a readyAfterStartupChecks without the check, staying SEALED", async () => {
    const { runtime, registry } = persistent()
    expect(() => runtime.ready()).toThrow(expect.objectContaining({ code: "CONFIGURATION_ERROR", message: expect.stringContaining(MISSING) }))
    expect(await failure(runtime.readyAfterStartupChecks())).toEqual(new ConfigurationError(MISSING))
    expect(await failure(runtime.readyAfterStartupChecks({ satisfiedReadiness: new Set(["database"]), startupChecks: [{ key: "other", check: async () => undefined }] }))).toEqual(new ConfigurationError(MISSING))
    expect(registry.state).toBe("SEALED")
    expect(() => runtime.get("anything")).toThrow(/not READY/)
  })

  it("refuses the key claimed through satisfiedReadiness, before any check runs", async () => {
    const { runtime, registry } = persistent()
    expect(() => runtime.ready(new Set([FRAMEWORK_SCHEMA_VERSION_CHECK_KEY]))).toThrow(expect.objectContaining({ code: "CONFIGURATION_ERROR", message: expect.stringContaining(CLAIMED) }))
    const log: string[] = []
    expect(await failure(runtime.readyAfterStartupChecks({ satisfiedReadiness: new Set([FRAMEWORK_SCHEMA_VERSION_CHECK_KEY]), startupChecks: [passing(log), scopes()] }))).toEqual(new ConfigurationError(CLAIMED))
    expect(log).toEqual([])
    expect(registry.state).toBe("SEALED")
    // The claim is refused even by a plan that does not require the check.
    expect(() => compiled().runtime.ready(new Set([FRAMEWORK_SCHEMA_VERSION_CHECK_KEY]))).toThrow(expect.objectContaining({ code: "CONFIGURATION_ERROR", message: expect.stringContaining(CLAIMED) }))
  })

  it("becomes READY once the check passes", async () => {
    const { runtime, registry } = persistent()
    const log: string[] = []
    await runtime.readyAfterStartupChecks({ startupChecks: [passing(log), scopes()] })
    expect(log).toEqual(["schema"])
    expect(registry.state).toBe("READY")
  })

  it("stays SEALED when the check fails, and can retry once the schema is migrated", async () => {
    const { runtime, registry } = persistent()
    const behind = new ConfigurationError("PostgreSQL framework schema is missing reference migrations: 0006_schema_version (not recorded in public.xonava_schema_version)")
    expect(await failure(runtime.readyAfterStartupChecks({ startupChecks: [{ key: frameworkSchemaCheckKey("primary"), check: async () => { throw behind } }] }))).toBe(behind)
    expect(registry.state).toBe("SEALED")
    await runtime.readyAfterStartupChecks({ startupChecks: [passing(), scopes()] })
    expect(registry.state).toBe("READY")
  })

  it("still requires the plan's ports and other readiness after the check passes", async () => {
    const { runtime, registry } = compiled(datasource("primary"), entity("orders", { datasourceKey: "primary", requiredPorts: [{ key: "clock", capability: "clock" }], readiness: [{ key: "database", description: "database reachable" }] }))
    expect(await failure(runtime.readyAfterStartupChecks({ satisfiedReadiness: new Set(["database"]), startupChecks: [passing(), scopes()] }))).toEqual(new ConfigurationError("Runtime cannot become READY: required binding clock is missing. Fix: bind clock before calling ready, or mark the requirement optional."))
    runtime.bind("clock", {})
    expect(await failure(runtime.readyAfterStartupChecks({ startupChecks: [passing(), scopes()] }))).toEqual(new ConfigurationError(unmet("database")))
    expect(registry.state).toBe("SEALED")
    await runtime.readyAfterStartupChecks({ satisfiedReadiness: new Set(["database"]), startupChecks: [passing(), scopes()] })
    expect(registry.state).toBe("READY")
  })

  it("requires one check per datasource: a check for one datasource never satisfies another", async () => {
    const { runtime, registry } = twoDatasources()
    const log: string[] = []
    const both = (key: string) => [forDatasource(key, log), scopes(key)]
    expect(await failure(runtime.readyAfterStartupChecks({ startupChecks: both("primary") }))).toEqual(new ConfigurationError(unmet("framework-schema-version:reporting, framework-idempotency-scopes:reporting")))
    expect(await failure(runtime.readyAfterStartupChecks({ startupChecks: both("reporting") }))).toEqual(new ConfigurationError(unmet("framework-schema-version:primary, framework-idempotency-scopes:primary")))
    expect(await failure(runtime.readyAfterStartupChecks())).toEqual(new ConfigurationError(unmet("framework-schema-version:primary, framework-idempotency-scopes:primary, framework-schema-version:reporting, framework-idempotency-scopes:reporting")))
    expect(registry.state).toBe("SEALED")
    await runtime.readyAfterStartupChecks({ startupChecks: [...both("primary"), ...both("reporting")] })
    expect(log).toEqual(["primary", "reporting", "primary", "reporting"])
    expect(registry.state).toBe("READY")
  })

  it("requires the legacy idempotency scope check separately: the schema check alone never satisfies it", async () => {
    const { runtime, registry } = persistent()
    expect(await failure(runtime.readyAfterStartupChecks({ startupChecks: [passing()] }))).toEqual(new ConfigurationError(unmet("framework-idempotency-scopes:primary")))
    expect(await failure(runtime.readyAfterStartupChecks({ startupChecks: [scopes()] }))).toEqual(new ConfigurationError(unmet("framework-schema-version:primary")))
    const legacyRows = new ConfigurationError("legacy tenant: idempotency scope rows remain; run migrateLegacyIdempotencyScopes")
    expect(await failure(runtime.readyAfterStartupChecks({ startupChecks: [passing(), { key: frameworkIdempotencyScopesCheckKey("primary"), check: async () => { throw legacyRows } }] }))).toBe(legacyRows)
    expect(registry.state).toBe("SEALED")
    await runtime.readyAfterStartupChecks({ startupChecks: [passing(), scopes()] })
    expect(registry.state).toBe("READY")
  })

  it("cannot be declared by a definition, claimed through satisfiedReadiness or keyed without a datasource", () => {
    const registry = new FrameworkDefinitionRegistry()
    registry.register(datasource("primary"))
    registry.register(entity("orders", { datasourceKey: "primary", readiness: [scopesRequirementFor("primary")] }))
    expect(() => compileFramework(registry, { frameworkVersion: "0.4.0", sourceRevision: "test" })).toThrow(expect.objectContaining({ code: "CONFIGURATION_ERROR", message: expect.stringContaining("readiness requirement framework-idempotency-scopes:primary in entity:orders is reserved: the compiler adds it to every plan that declares a datasource") }))
    const { runtime } = twoDatasources()
    const message = (key: string) => new ConfigurationError(`readiness ${key} cannot be asserted by name: only a passed startup check satisfies it. Fix: pass the adapter's legacy idempotency scope check to readyAfterStartupChecks.`)
    expect(() => runtime.ready(new Set(["framework-idempotency-scopes:reporting"]))).toThrow(message("framework-idempotency-scopes:reporting"))
    expect(() => runtime.ready(new Set([FRAMEWORK_IDEMPOTENCY_SCOPES_CHECK_KEY]))).toThrow(message(FRAMEWORK_IDEMPOTENCY_SCOPES_CHECK_KEY))
    expect(frameworkIdempotencyScopesCheckKey("a b")).toBe("framework-idempotency-scopes:a b")
    for (const bad of ["", "  ", undefined as unknown as string]) expect(() => frameworkIdempotencyScopesCheckKey(bad)).toThrow(expect.objectContaining({ code: "CONFIGURATION_ERROR", message: expect.stringContaining("framework idempotency scopes check needs a non-empty datasource key") }))
    expect(isFrameworkIdempotencyScopesCheckKey("framework-idempotency-scopes")).toBe(true)
    expect(isFrameworkIdempotencyScopesCheckKey("framework-idempotency-scopes:x")).toBe(true)
    expect(isFrameworkIdempotencyScopesCheckKey("framework-idempotency-scopesx")).toBe(false)
    expect(isFrameworkIdempotencyScopesCheckKey("framework-schema-version:x")).toBe(false)
  })

  it("no longer maps the bare legacy key to a datasource: it satisfies nothing, with one datasource or several", async () => {
    const bare: FrameworkStartupCheck = { key: FRAMEWORK_SCHEMA_VERSION_CHECK_KEY, check: async () => undefined }
    const several = twoDatasources()
    expect(await failure(several.runtime.readyAfterStartupChecks({ startupChecks: [bare] }))).toEqual(new ConfigurationError(unmet("framework-schema-version:primary, framework-idempotency-scopes:primary, framework-schema-version:reporting, framework-idempotency-scopes:reporting")))
    expect(several.registry.state).toBe("SEALED")
    const single = persistent()
    expect(await failure(single.runtime.readyAfterStartupChecks({ startupChecks: [bare] }))).toEqual(new ConfigurationError(MISSING))
    expect(single.registry.state).toBe("SEALED")
    expect(single.runtime.plan.readiness.requirements.map((requirement) => requirement.key)).not.toContain(FRAMEWORK_SCHEMA_VERSION_CHECK_KEY)
    await single.runtime.readyAfterStartupChecks({ startupChecks: [passing(), scopes()] })
    expect(single.registry.state).toBe("READY")
  })

  it("refuses every per-datasource key claimed through satisfiedReadiness", () => {
    const { runtime } = twoDatasources()
    expect(() => runtime.ready(new Set(["framework-schema-version:reporting"]))).toThrow(new ConfigurationError(claimed("framework-schema-version:reporting")))
  })

  it("names the check keys", () => {
    expect(frameworkSchemaCheckKey("a b")).toBe("framework-schema-version:a b")
    for (const bad of ["", "  ", undefined as unknown as string]) expect(() => frameworkSchemaCheckKey(bad)).toThrow(expect.objectContaining({ code: "CONFIGURATION_ERROR", message: expect.stringContaining("framework schema check needs a non-empty datasource key") }))
    expect(isFrameworkSchemaCheckKey("framework-schema-version")).toBe(true)
    expect(isFrameworkSchemaCheckKey("framework-schema-version:x")).toBe(true)
    expect(isFrameworkSchemaCheckKey("framework-schema-versions")).toBe(false)
    expect(isFrameworkSchemaCheckKey("database")).toBe(false)
  })

  it("lets a plan without a datasource become READY without the check", async () => {
    const plain = compiled(entity("orders"))
    plain.runtime.ready()
    expect(plain.registry.state).toBe("READY")
    const checked = compiled(entity("orders"))
    await checked.runtime.readyAfterStartupChecks({ startupChecks: [passing(), scopes()] })
    expect(checked.registry.state).toBe("READY")
  })
})
