import { ErrorCode } from "@openfeature/server-sdk"
import { describe, expect, it } from "vitest"
import { createOpenFeatureFlagProvider, createOpenFeatureTelemetryHook, createXonavaOpenFeatureProvider } from "../index"
import { clientFor, context, flagTypes, inMemoryVendor, nativeProvider, recorder } from "./support"
import { toFlatFeatureFlagContext } from "@xonava/core/feature-flags"

const flat = () => toFlatFeatureFlagContext(context())

describe("createOpenFeatureTelemetryHook", () => {
  it("reports one event per evaluation without value or context", async () => {
    const t = recorder()
    const client = await clientFor(inMemoryVendor())
    client.addHooks(createOpenFeatureTelemetryHook({ telemetry: t.port }))
    await client.getStringValue("ui.theme", "light", flat())
    await client.getBooleanValue("checkout.new", false, flat())
    await client.getNumberValue("limits.items", 0, flat())
    expect(t.seen).toHaveLength(3)
    expect(t.seen[0]).toMatchObject({ name: "feature_flag.evaluated", severity: "debug", attributes: { flagKey: "ui.theme", outcome: "success", source: "openfeature", valueType: "string", variant: "dark", reason: "STATIC" } })
    expect(typeof t.seen[0]!.attributes.durationMs).toBe("number")
    const text = JSON.stringify(t.seen)
    expect(text).not.toContain("t-1")
    expect(text).not.toContain("u-1")
    expect(text).not.toContain("pro")
  })
  it("reports failures with the OpenFeature error code, and the default value is not hidden", async () => {
    const t = recorder()
    const client = await clientFor(inMemoryVendor())
    client.addHooks(createOpenFeatureTelemetryHook({ telemetry: t.port }))
    expect(await client.getBooleanValue("missing", true, flat())).toBe(true)
    expect(await client.getBooleanValue("ui.theme", false, flat())).toBe(false)
    expect(t.seen[0]).toMatchObject({ severity: "warn", attributes: { flagKey: "missing", outcome: "error", errorCode: ErrorCode.FLAG_NOT_FOUND } })
    expect(t.seen[1]).toMatchObject({ attributes: { outcome: "error", errorCode: ErrorCode.TYPE_MISMATCH } })
  })
  it("omits the value type for object evaluations", async () => {
    const t = recorder()
    const client = await clientFor(inMemoryVendor())
    client.addHooks(createOpenFeatureTelemetryHook({ telemetry: t.port }))
    await client.getObjectValue("anything", {}, flat())
    expect(Object.hasOwn(t.seen[0]!.attributes, "valueType")).toBe(false)
  })
  it("never breaks an evaluation when telemetry throws", async () => {
    for (const emit of [() => { throw new Error("x") }, async () => { throw new Error("y") }]) {
      const client = await clientFor(inMemoryVendor())
      client.addHooks(createOpenFeatureTelemetryHook({ telemetry: { emit } }))
      expect(await client.getStringValue("ui.theme", "light", flat())).toBe("dark")
    }
  })
  it("times with the injected clock and survives a broken hookData", () => {
    let now = 10
    const t = recorder()
    const hook = createOpenFeatureTelemetryHook({ telemetry: t.port, clock: { now: () => new Date(now) } })
    const data = new Map<string, unknown>()
    const hookContext = { flagKey: "k", flagValueType: "boolean", hookData: data } as never
    hook.before!(hookContext)
    now = 35
    hook.finally!(hookContext, { flagKey: "k", flagMetadata: {}, value: true, reason: "STATIC" } as never)
    expect(t.seen[0]!.attributes.durationMs).toBe(25)
    const broken = { flagKey: "k", flagValueType: "boolean", hookData: { set: () => { throw new Error("no") }, get: () => { throw new Error("no") } } } as never
    expect(() => { hook.before!(broken); hook.finally!(broken, { value: true } as never) }).not.toThrow()
    expect(t.seen).toHaveLength(1)
  })
  it("a bridged client emits one event itself; hooking it too is the caller's choice", async () => {
    const t = recorder()
    const provider = createOpenFeatureFlagProvider({ client: await clientFor(inMemoryVendor()), flags: flagTypes, telemetry: t.port })
    await provider.evaluate("ui.theme", context())
    expect(t.seen).toHaveLength(1)
    const ofClient = await clientFor(createXonavaOpenFeatureProvider({ provider: nativeProvider(), telemetry: t.port }))
    await ofClient.getStringValue("ui.theme", "x", flat())
    expect(t.seen).toHaveLength(2)
  })
})
