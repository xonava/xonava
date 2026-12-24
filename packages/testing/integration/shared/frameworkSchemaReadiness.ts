import { expect, it } from "vitest"
import { CRUD } from "@xonava/adapters/http"
import { compileFramework, frameworkIdempotencyScopesCheckKey, frameworkSchemaCheckKey, FrameworkDefinitionRegistry, FrameworkRuntimeRegistry, type FrameworkStartupCheck, type SchemaGuard } from "@xonava/core/bootstrap"
import { ConfigurationError } from "@xonava/core/domain"
import { adapterDeps, inMemoryOrders, orders, ordersRequestNormalization } from "../../tests/ownershipGuideExample.js"

/**
 * One database prepared three ways. Each check is the adapter's `create*FrameworkSchemaCheck` pointed at one of them.
 */
export interface FrameworkSchemaReadinessDriver {
  /** The datasource adapter named in the compiled plan, e.g. "@xonava/adapters/drizzle-pg". */
  readonly adapter: string
  /** Every shipped reference migration applied. `datasourceKey` makes it the check of that datasource. */
  migrated(datasourceKey?: string): FrameworkStartupCheck
  /** Every shipped migration applied, then some version rows deleted. */
  missingRows(datasourceKey?: string): FrameworkStartupCheck
  /** The exact error of `missingRows()`. */
  readonly missingRowsError: string
  /** The migrations before the schema version file applied: a database last migrated before 0.3.5. */
  beforeVersionTable(datasourceKey?: string): FrameworkStartupCheck
  /** The legacy idempotency scope check over the `migrated()` database, which holds no legacy row. */
  legacyScopes(datasourceKey?: string): FrameworkStartupCheck
  /** A schema guard over the `migrated()` database. */
  migratedGuard(datasourceKey?: string): SchemaGuard
  /** A schema guard over the `beforeVersionTable()` database. */
  beforeVersionTableGuard(datasourceKey?: string): SchemaGuard
  /** The exact error of `beforeVersionTable()`. */
  readonly beforeVersionTableError: string
  /** Applies the schema version reference migration to the `beforeVersionTable()` database (the upgrade step). */
  applyVersionMigration(): Promise<void>
}

const unmet = (keys: string) => `Framework is not ready: readiness requirements are unmet (${keys}). Fix: run the startup checks for these requirements and pass them to readyAfterStartupChecks.`
/** The datasource-named wrapper of a check failure: the inner message split at its fix. */
const named = (datasource: string, inner: string) => {
  const [, what, fix] = /^([^]*?)\.?\s*Fix: ([^]*?)\.?\s*$/.exec(inner)!
  return `framework schema check failed for datasource ${datasource}: ${what}. Fix: for datasource ${datasource}, ${fix}.`
}
const MISSING_REQUIREMENT = unmet("framework-schema-version:primary, framework-idempotency-scopes:primary")

/** A plan with one datasource and an entity stored in it, and a SEALED runtime for it. */
function sealedRuntime(adapter: string, datasourceKeys: readonly string[] = ["primary"]) {
  const registry = new FrameworkDefinitionRegistry()
  for (const key of datasourceKeys) registry.register({ kind: "datasource", key, definitionVersion: 1, adapter, capabilities: ["transactions"] })
  registry.register({ kind: "entity", key: "orders", definitionVersion: 1, datasourceKey: datasourceKeys[0]!, requiredCapabilities: ["transactions"], requiredPorts: [{ key: "database", capability: "database" }] })
  const plan = compileFramework(registry, { frameworkVersion: "0.11.1", sourceRevision: "integration", availableCapabilities: ["transactions"] })
  const runtime = new FrameworkRuntimeRegistry(plan, registry).bind("database", { adapter })
  return { plan, registry, runtime }
}

async function rejection(promise: Promise<unknown>): Promise<Error> {
  const error = await promise.then(() => undefined, (caught: unknown) => caught)
  expect(error).toBeInstanceOf(ConfigurationError)
  return error as Error
}

/** A runtime whose plan declares a datasource reaches READY only through the adapter's schema version check, on a real database. */
export function defineFrameworkSchemaReadinessScenarios(driver: FrameworkSchemaReadinessDriver): void {
  it("requires the framework schema version check in a plan with a datasource", () => {
    expect(sealedRuntime(driver.adapter).plan.readiness.requirements.map((requirement) => requirement.key)).toEqual([frameworkSchemaCheckKey("primary"), frameworkIdempotencyScopesCheckKey("primary")])
  })

  it("reaches READY against a migrated database once the check passes", async () => {
    const { registry, runtime } = sealedRuntime(driver.adapter)
    await runtime.readyAfterStartupChecks({ startupChecks: [driver.migrated("primary"), driver.legacyScopes("primary")] })
    expect(registry.state).toBe("READY")
    expect(runtime.get("database")).toEqual({ adapter: driver.adapter })
  })

  it("no longer lets a check created without datasourceKey satisfy a plan, even with one datasource", async () => {
    const { registry, runtime } = sealedRuntime(driver.adapter)
    expect((await rejection(runtime.readyAfterStartupChecks({ startupChecks: [driver.migrated(), driver.legacyScopes()] }))).message).toBe(MISSING_REQUIREMENT)
    expect(registry.state).toBe("SEALED")
  })

  it("stays SEALED against a migrated database when the check is not run", async () => {
    const { registry, runtime } = sealedRuntime(driver.adapter)
    expect(() => runtime.ready()).toThrow(new ConfigurationError(MISSING_REQUIREMENT))
    expect((await rejection(runtime.readyAfterStartupChecks())).message).toBe(MISSING_REQUIREMENT)
    expect(registry.state).toBe("SEALED")
  })

  it("stays SEALED with the check's error when version rows are missing", async () => {
    const { registry, runtime } = sealedRuntime(driver.adapter)
    expect((await rejection(runtime.readyAfterStartupChecks({ startupChecks: [driver.missingRows()] }))).message).toBe(driver.missingRowsError)
    expect(registry.state).toBe("SEALED")
    expect(() => runtime.get("database")).toThrow(new ConfigurationError("Runtime access refused: the runtime is not READY, so its bindings are not trusted yet. Fix: complete bootstrap (bind ports, then ready) before resolving a binding."))
  })

  it("requires one check per datasource: a plan with two datasources stays SEALED until each has its own passed check", async () => {
    const { registry, runtime } = sealedRuntime(driver.adapter, ["primary", "reporting"])
    expect(runtime.plan.readiness.requirements.map((requirement) => requirement.key)).toEqual([frameworkSchemaCheckKey("primary"), frameworkIdempotencyScopesCheckKey("primary"), frameworkSchemaCheckKey("reporting"), frameworkIdempotencyScopesCheckKey("reporting")])
    // One passed check, for either key, never satisfies the other datasource; a check without datasourceKey satisfies neither.
    expect((await rejection(runtime.readyAfterStartupChecks({ startupChecks: [driver.migrated("primary"), driver.legacyScopes("primary")] }))).message).toBe(unmet("framework-schema-version:reporting, framework-idempotency-scopes:reporting"))
    expect((await rejection(runtime.readyAfterStartupChecks({ startupChecks: [driver.migrated("reporting"), driver.legacyScopes("reporting")] }))).message).toBe(unmet("framework-schema-version:primary, framework-idempotency-scopes:primary"))
    expect((await rejection(runtime.readyAfterStartupChecks({ startupChecks: [driver.migrated(), driver.legacyScopes()] }))).message).toBe(unmet("framework-schema-version:primary, framework-idempotency-scopes:primary, framework-schema-version:reporting, framework-idempotency-scopes:reporting"))
    expect(registry.state).toBe("SEALED")
    await runtime.readyAfterStartupChecks({ startupChecks: [driver.migrated("primary"), driver.migrated("reporting"), driver.legacyScopes("primary"), driver.legacyScopes("reporting")] })
    expect(registry.state).toBe("READY")
  })

  it("refuses READY naming the datasource whose database is behind", async () => {
    const { registry, runtime } = sealedRuntime(driver.adapter, ["primary", "reporting"])
    const error = await rejection(runtime.readyAfterStartupChecks({ startupChecks: [driver.migrated("primary"), driver.legacyScopes("primary"), driver.missingRows("reporting")] }))
    expect(error.message).toBe(named("reporting", driver.missingRowsError))
    expect(registry.state).toBe("SEALED")
    const first = await rejection(runtime.readyAfterStartupChecks({ startupChecks: [driver.beforeVersionTable("primary"), driver.migrated("reporting"), driver.legacyScopes("primary"), driver.legacyScopes("reporting")] }))
    expect(first.message).toBe(named("primary", driver.beforeVersionTableError))
    expect(registry.state).toBe("SEALED")
  })

  it("CRUD() with a schemaGuard refuses before its first query on a database that is not migrated", async () => {
    const guard = driver.beforeVersionTableGuard("primary")
    const store = inMemoryOrders([])
    const queried: string[] = []
    const handlers = CRUD(orders, {
      adapterDeps,
      requestNormalization: ordersRequestNormalization(async () => ({ userId: "alice", tenantId: "t1", sessionId: "s1" })),
      scope: { scope: "tenant" },
      createPersistence: (context) => { queried.push("persistence"); return store.createPersistence(context) },
      getCacheAdapter: async () => ({}) as never,
      schemaGuard: guard,
    })
    const refusal = named("primary", driver.beforeVersionTableError)
    expect((await rejection(handlers.list(new Request("https://shop.test/orders")))).message).toBe(refusal)
    expect((await rejection(handlers.list(new Request("https://shop.test/orders")))).message).toBe(refusal)
    expect(queried).toEqual([])
  })

  it("lets CRUD() through on a migrated database", async () => {
    const handlers = CRUD(orders, {
      adapterDeps,
      requestNormalization: ordersRequestNormalization(async () => ({ userId: "alice", tenantId: "t1", sessionId: "s1" })),
      scope: { scope: "tenant" },
      createPersistence: inMemoryOrders([]).createPersistence,
      getCacheAdapter: async () => ({}) as never,
      schemaGuard: driver.migratedGuard("primary"),
    })
    expect((await handlers.list(new Request("https://shop.test/orders"))).status).toBe(200)
    expect((await handlers.list(new Request("https://shop.test/orders"))).status).toBe(200)
  })

  it("stays SEALED on a database migrated before the version table, and reaches READY after the version migration", async () => {
    const { registry, runtime } = sealedRuntime(driver.adapter)
    expect((await rejection(runtime.readyAfterStartupChecks({ startupChecks: [driver.beforeVersionTable()] }))).message).toBe(driver.beforeVersionTableError)
    expect(registry.state).toBe("SEALED")
    const guard = driver.beforeVersionTableGuard()
    await expect(guard.assert()).rejects.toThrow(new ConfigurationError(driver.beforeVersionTableError))
    await driver.applyVersionMigration()
    await expect(guard.assert()).resolves.toBeUndefined()
    await runtime.readyAfterStartupChecks({ startupChecks: [driver.beforeVersionTable("primary"), driver.legacyScopes("primary")] })
    expect(registry.state).toBe("READY")
  })
}
