import { expect, it } from "vitest"
import { compileFramework, FRAMEWORK_SCHEMA_VERSION_CHECK_KEY, FrameworkDefinitionRegistry, FrameworkRuntimeRegistry, type FrameworkStartupCheck } from "@xonava/core/bootstrap"
import { ConfigurationError } from "@xonava/core/domain"

/**
 * One database prepared three ways. Each check is the adapter's `create*FrameworkSchemaCheck` pointed at one of them.
 */
export interface FrameworkSchemaReadinessDriver {
  /** The datasource adapter named in the compiled plan, e.g. "@xonava/adapters/drizzle-pg". */
  readonly adapter: string
  /** Every shipped reference migration applied. */
  migrated(): FrameworkStartupCheck
  /** Every shipped migration applied, then some version rows deleted. */
  missingRows(): FrameworkStartupCheck
  /** The exact error of `missingRows()`. */
  readonly missingRowsError: string
  /** The migrations before the schema version file applied: a database last migrated before 0.3.5. */
  beforeVersionTable(): FrameworkStartupCheck
  /** The exact error of `beforeVersionTable()`. */
  readonly beforeVersionTableError: string
  /** Applies the schema version reference migration to the `beforeVersionTable()` database (the upgrade step). */
  applyVersionMigration(): Promise<void>
}

const MISSING_REQUIREMENT = "framework readiness requirements missing: framework-schema-version"

/** A plan with one datasource and an entity stored in it, and a SEALED runtime for it. */
function sealedRuntime(adapter: string) {
  const registry = new FrameworkDefinitionRegistry()
  registry.register({ kind: "datasource", key: "primary", definitionVersion: 1, adapter, capabilities: ["transactions"] })
  registry.register({ kind: "entity", key: "orders", definitionVersion: 1, datasourceKey: "primary", requiredCapabilities: ["transactions"], requiredPorts: [{ key: "database", capability: "database" }] })
  const plan = compileFramework(registry, { frameworkVersion: "0.4.0", sourceRevision: "integration", availableCapabilities: ["transactions"] })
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
    expect(sealedRuntime(driver.adapter).plan.readiness.requirements.map((requirement) => requirement.key)).toEqual([FRAMEWORK_SCHEMA_VERSION_CHECK_KEY])
  })

  it("reaches READY against a migrated database once the check passes", async () => {
    const { registry, runtime } = sealedRuntime(driver.adapter)
    await runtime.readyAfterStartupChecks({ startupChecks: [driver.migrated()] })
    expect(registry.state).toBe("READY")
    expect(runtime.get("database")).toEqual({ adapter: driver.adapter })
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
    expect(() => runtime.get("database")).toThrow(new ConfigurationError("runtime is not READY"))
  })

  it("stays SEALED on a database migrated before the version table, and reaches READY after the version migration", async () => {
    const { registry, runtime } = sealedRuntime(driver.adapter)
    expect((await rejection(runtime.readyAfterStartupChecks({ startupChecks: [driver.beforeVersionTable()] }))).message).toBe(driver.beforeVersionTableError)
    expect(registry.state).toBe("SEALED")
    await driver.applyVersionMigration()
    await runtime.readyAfterStartupChecks({ startupChecks: [driver.beforeVersionTable()] })
    expect(registry.state).toBe("READY")
  })
}
