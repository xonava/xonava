import { describe, expect, it } from "vitest"
import { createGuardedFeatureFlagProvider, toFlatFeatureFlagContext, type FeatureFlagContext, type FeatureFlagFact, type FeatureFlagProvider } from "@xonava/core/feature-flags"
import { createOpenFeatureFlagProvider, createXonavaOpenFeatureProvider } from "../index"
import { FLAG_SET, at, clientFor, context, fixedClock, flagTypes, inMemoryVendor, nativeProvider, tenant } from "./support"

/**
 * Differential contract: one flag set, three routes. `native` is a Xonava provider; `viaVendor` is the same flags in an OpenFeature
 * vendor read through `createOpenFeatureFlagProvider`; `viaXonava` is the native provider read by an OpenFeature client through
 * `createXonavaOpenFeatureProvider`. They must agree on value, variant and reason for every flag and context, and on refusal for
 * every flag that does not exist.
 */
const contexts: FeatureFlagContext[] = [
  context(),
  { scope: tenant },
  context({ scope: { kind: "application", applicationKey: "app" }, attributes: { beta: true, seats: 3 } }),
  context({ scope: { kind: "system", systemKey: "sys" }, principal: { id: "svc", kind: "service" }, attributes: {} }),
  context({ scope: { kind: "platform", platformKey: "plat" }, principal: { id: "anon", kind: "anonymous" } }),
]

async function routes() {
  const native = createGuardedFeatureFlagProvider(nativeProvider(), { clock: fixedClock })
  const viaVendor = createOpenFeatureFlagProvider({ client: await clientFor(inMemoryVendor()), flags: flagTypes, clock: fixedClock })
  const client = await clientFor(createXonavaOpenFeatureProvider({ provider: nativeProvider(), clock: fixedClock }))
  const viaXonava: FeatureFlagProvider = {
    async evaluate(key, ctx): Promise<FeatureFlagFact> {
      const flat = toFlatFeatureFlagContext(ctx)
      const definition = flagTypes[key as keyof typeof flagTypes]
      const details = definition.type === "boolean" ? await client.getBooleanDetails(key, definition.default, flat)
        : definition.type === "string" ? await client.getStringDetails(key, definition.default, flat)
        : await client.getNumberDetails(key, definition.default, flat)
      if (details.errorCode !== undefined) throw new Error(details.errorCode)
      return { key, value: details.value, ...(details.variant !== undefined ? { variant: details.variant } : {}), reason: details.reason ?? "UNKNOWN", evaluatedAt: at }
    },
  }
  return { native, viaVendor, viaXonava }
}

describe("OpenFeature bridge agrees with the native provider", () => {
  for (const key of Object.keys(FLAG_SET)) {
    it(`flag ${key}: same value, variant and reason on every route for every context`, async () => {
      const { native, viaVendor, viaXonava } = await routes()
      for (const ctx of contexts) {
        const expected = await native.evaluate(key, ctx)
        for (const route of [viaVendor, viaXonava]) {
          const actual = await route.evaluate(key, ctx)
          expect({ key: actual.key, value: actual.value, variant: actual.variant, reason: actual.reason }).toEqual({ key: expected.key, value: expected.value, variant: expected.variant, reason: expected.reason })
          expect(typeof actual.value).toBe(typeof expected.value)
        }
      }
    })
  }
  it("an absent flag is refused on the native route and by both bridges", async () => {
    const { native, viaVendor } = await routes()
    await expect(native.evaluate("absent", context())).rejects.toBeDefined()
    await expect(createOpenFeatureFlagProvider({ client: await clientFor(inMemoryVendor()), flags: { absent: { type: "boolean", default: true } }, clock: fixedClock }).evaluate("absent", context())).rejects.toMatchObject({ code: "NOT_FOUND" })
    await expect(viaVendor.evaluate("absent", context())).rejects.toMatchObject({ code: "NOT_FOUND" })
    const client = await clientFor(createXonavaOpenFeatureProvider({ provider: nativeProvider() }))
    expect(await client.getBooleanDetails("absent", true, toFlatFeatureFlagContext(context()))).toMatchObject({ value: true, reason: "ERROR" })
  })
  it("a declared type that disagrees with the flag is refused identically", async () => {
    const wrongType = createOpenFeatureFlagProvider({ client: await clientFor(inMemoryVendor()), flags: { "ui.theme": { type: "boolean", default: false } }, clock: fixedClock })
    await expect(wrongType.evaluate("ui.theme", context())).rejects.toMatchObject({ code: "VALIDATION_ERROR" })
    const client = await clientFor(createXonavaOpenFeatureProvider({ provider: nativeProvider() }))
    expect(await client.getBooleanDetails("ui.theme", false, toFlatFeatureFlagContext(context()))).toMatchObject({ errorCode: "TYPE_MISMATCH", value: false })
  })
  it("falsy values (false, 0, empty string) survive every route", async () => {
    const { viaVendor, viaXonava } = await routes()
    for (const route of [viaVendor, viaXonava]) {
      expect((await route.evaluate("checkout.legacy", context())).value).toBe(false)
      expect((await route.evaluate("limits.zero", context())).value).toBe(0)
      expect((await route.evaluate("ui.empty", context())).value).toBe("")
    }
  })
})
