import { InMemoryProvider, OpenFeature, type Client, type EvaluationDetails, type FlagValue } from "@openfeature/server-sdk"
import type { ExecutionScope } from "@xonava/core/domain"
import type { FeatureFlagContext, FeatureFlagFact, FeatureFlagProvider } from "@xonava/core/feature-flags"
import type { TelemetryEvent, TelemetryPort } from "@xonava/core/telemetry"

export const tenant: ExecutionScope = { kind: "tenant", tenantId: "t-1" }
export const context = (o: Partial<FeatureFlagContext> = {}): FeatureFlagContext => ({ scope: tenant, principal: { id: "u-1", kind: "human" }, attributes: { plan: "pro" }, ...o })
export const at = new Date("2026-01-01T00:00:00.000Z")
export const fixedClock = { now: () => at }

export function recorder(): { readonly seen: TelemetryEvent[]; readonly port: TelemetryPort } {
  const seen: TelemetryEvent[] = []
  return { seen, port: { emit: (e) => { seen.push(e) } } }
}

/** The one flag set both sides serve: (key, value, variant) as OpenFeature's in-memory vendor and as a native Xonava provider. */
export const FLAG_SET = {
  "checkout.new": { variants: { on: true, off: false }, defaultVariant: "on", value: true },
  "checkout.legacy": { variants: { on: true, off: false }, defaultVariant: "off", value: false },
  "ui.theme": { variants: { light: "light", dark: "dark" }, defaultVariant: "dark", value: "dark" },
  "limits.items": { variants: { small: 10, large: 100 }, defaultVariant: "large", value: 100 },
  "limits.zero": { variants: { none: 0 }, defaultVariant: "none", value: 0 },
  "ui.empty": { variants: { empty: "" }, defaultVariant: "empty", value: "" },
} as const

export const flagTypes = {
  "checkout.new": { type: "boolean", default: false },
  "checkout.legacy": { type: "boolean", default: true },
  "ui.theme": { type: "string", default: "light" },
  "limits.items": { type: "number", default: -1 },
  "limits.zero": { type: "number", default: -1 },
  "ui.empty": { type: "string", default: "x" },
} as const

export function nativeProvider(): FeatureFlagProvider {
  return {
    async evaluate(key): Promise<FeatureFlagFact> {
      const flag = Object.hasOwn(FLAG_SET, key) ? FLAG_SET[key as keyof typeof FLAG_SET] : undefined
      if (!flag) throw Object.assign(new Error("absent"), { code: "NOT_FOUND" })
      return { key, value: flag.value, variant: flag.defaultVariant, reason: "STATIC", evaluatedAt: at }
    },
  }
}

export function inMemoryVendor(): InMemoryProvider {
  const config: Record<string, { disabled: false; variants: Record<string, FlagValue>; defaultVariant: string }> = {}
  for (const [key, flag] of Object.entries(FLAG_SET)) config[key] = { disabled: false, variants: { ...flag.variants }, defaultVariant: flag.defaultVariant }
  return new InMemoryProvider(config)
}

let domains = 0
export async function clientFor(provider: Parameters<typeof OpenFeature.setProviderAndWait>[1]): Promise<Client> {
  const domain = `d${++domains}`
  await OpenFeature.setProviderAndWait(domain, provider)
  return OpenFeature.getClient(domain)
}

export function detailsOf<T extends boolean | string | number>(o: Partial<EvaluationDetails<T>> & { value: T }): EvaluationDetails<T> {
  return { flagKey: "k", flagMetadata: {}, ...o } as EvaluationDetails<T>
}
