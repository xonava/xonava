import { describe, expect, it } from "vitest"
import { ConfigurationError } from "../../domain/errors"
import type { CompiledFrameworkPlan } from "../compiledPlan"
import { FrameworkDefinitionRegistry } from "../definitionRegistry"
import { runFrameworkStartupChecks, type FrameworkStartupCheck } from "../readiness"
import { FrameworkRuntimeRegistry } from "../runtimeRegistry"

const plan = (requirements: readonly string[]): CompiledFrameworkPlan => ({
  readiness: { requirements: requirements.map((key) => ({ key, description: key })) },
  runtimeBindings: { requiredPorts: [], workerBindings: [], startupOrder: [] },
} as unknown as CompiledFrameworkPlan)

const sealedRuntime = (requirements: readonly string[]) => {
  const registry = new FrameworkDefinitionRegistry()
  for (const [from, to] of [["OPEN", "NORMALIZING"], ["NORMALIZING", "RESOLVING"], ["RESOLVING", "COMPILING"], ["COMPILING", "SEALED"]] as const) registry.transition(from, to)
  return { registry, runtime: new FrameworkRuntimeRegistry(plan(requirements), registry) }
}

const recording = (log: string[], key: string, failure?: Error): FrameworkStartupCheck => ({ key, check: async () => { log.push(key); if (failure) throw failure } })

const rejection = async (promise: Promise<unknown>, message: string) => {
  const error = await promise.then(() => undefined, (caught: unknown) => caught)
  expect(error).toBeInstanceOf(ConfigurationError)
  expect((error as Error).message).toBe(message)
}

describe("framework startup checks", () => {
  it("runs the checks in order and returns their keys", async () => {
    const log: string[] = []
    const keys = await runFrameworkStartupChecks([recording(log, "framework-schema-version"), recording(log, "other")])
    expect(log).toEqual(["framework-schema-version", "other"])
    expect([...keys]).toEqual(["framework-schema-version", "other"])
    expect([...await runFrameworkStartupChecks([])]).toEqual([])
  })

  it("stops at the first failing check and rejects with its error", async () => {
    const log: string[] = []
    const failure = new ConfigurationError("schema is behind")
    await expect(runFrameworkStartupChecks([recording(log, "a"), recording(log, "b", failure), recording(log, "c")])).rejects.toBe(failure)
    expect(log).toEqual(["a", "b"])
  })

  it("validates the whole list before running any check", async () => {
    const log: string[] = []
    const valid = recording(log, "a")
    await rejection(runFrameworkStartupChecks("a" as never), "framework startup checks must be an array")
    for (const invalid of [null, {}, { key: "b" }, { key: " ", check: async () => undefined }, { key: 1, check: async () => undefined }, { key: "b", check: "no" }]) {
      await rejection(runFrameworkStartupChecks([valid, invalid as never]), "framework startup check needs a non-empty key and a check function")
    }
    await rejection(runFrameworkStartupChecks([valid, recording(log, "a")]), "Startup check a is registered twice, so one result would hide the other. Fix: register each startup check key once.")
    expect(log).toEqual([])
  })

  it("without checks, readyAfterStartupChecks applies the readiness rules of ready()", async () => {
    const { runtime, registry } = sealedRuntime(["database"])
    await rejection(runtime.readyAfterStartupChecks(), "Framework is not ready: readiness requirements are unmet (database). Fix: run the startup checks for these requirements and pass them to readyAfterStartupChecks.")
    expect(registry.state).toBe("SEALED")
    await runtime.readyAfterStartupChecks({ satisfiedReadiness: new Set(["database"]) })
    expect(registry.state).toBe("READY")
    const plain = sealedRuntime([])
    await plain.runtime.readyAfterStartupChecks()
    expect(plain.registry.state).toBe("READY")
  })

  it("counts each passed check as satisfied readiness, alongside the given keys", async () => {
    const log: string[] = []
    const { runtime, registry } = sealedRuntime(["database", "framework-schema-version:primary"])
    await runtime.readyAfterStartupChecks({ satisfiedReadiness: new Set(["database"]), startupChecks: [recording(log, "framework-schema-version:primary")] })
    expect(log).toEqual(["framework-schema-version:primary"])
    expect(registry.state).toBe("READY")
  })

  it("stays SEALED when a check fails", async () => {
    const { runtime, registry } = sealedRuntime([])
    const failure = new ConfigurationError("PostgreSQL framework schema is missing reference migrations: 0006_schema_version (not recorded in public.xonava_schema_version)")
    await expect(runtime.readyAfterStartupChecks({ startupChecks: [{ key: "framework-schema-version", check: async () => { throw failure } }] })).rejects.toBe(failure)
    expect(registry.state).toBe("SEALED")
    expect(() => runtime.get("anything")).toThrow(/not READY/)
  })
})
