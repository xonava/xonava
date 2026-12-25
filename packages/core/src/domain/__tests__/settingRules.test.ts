import { describe, expect, it } from "vitest"
import { chainAuditRecords } from "../../events/durability/auditChain"
import { createLiveClient } from "../../live-client/liveClient"
import { LIVE_LIMIT_RULES, LIVE_TIMING_RULES } from "../../live/liveLimits"
import { EXECUTION_BUDGET_RULES, validateExecutionBudget } from "../../operation/executionBudget"
import { resolveWebhookPolicy, WEBHOOK_DELIVERY_RULES } from "../../webhooks/delivery"
import { settingsWithDefaults, type NumberSettingRule, type SettingRules } from "../settings"

type Values = Record<string, number>
const Socket = class { close() { /* never opened */ } }
const client = (options: object) => createLiveClient({ url: "ws://localhost/live", WebSocket: Socket as never, ...options })
const MAX_TIMER = 2 ** 31 - 1

/** The groups that are set in one place. `defaults` is written out: a changed default has to be changed here on purpose. */
const GROUPS: Record<string, { rules: Record<string, NumberSettingRule>; defaults: Values; read: (values: object) => Values; strict: boolean }> = {
  webhooks: {
    rules: WEBHOOK_DELIVERY_RULES as never, read: (values) => resolveWebhookPolicy(values) as Values, strict: true,
    defaults: { maxAttempts: 8, delayMs: 5_000, backoffMultiplier: 4, maxDelayMs: 21_600_000, maxRetryAfterMs: 3_600_000, autoPauseAfter: 20, timeoutMs: 15_000, maxEndpointsPerTenant: 20 },
  },
  operations: { rules: EXECUTION_BUDGET_RULES as never, read: (values) => ({ ...validateExecutionBudget(values) }), strict: true, defaults: { maxNestingDepth: 8, maxDurationMs: 30_000 } },
  "live limits": {
    rules: LIVE_LIMIT_RULES as never, read: (values) => settingsWithDefaults("limits", LIVE_LIMIT_RULES, values) as Values, strict: true,
    defaults: { maxConnections: 10_000, maxConnectionsPerPrincipal: 20, maxSubscriptionsPerConnection: 100, maxInboundBytes: 4_096, maxInboundMessagesPer10s: 200, idleMs: 90_000, maxOutboundBytes: 262_144, maxHeldSignals: 256 },
  },
  "live timings": { rules: LIVE_TIMING_RULES as never, read: (values) => settingsWithDefaults("timings", LIVE_TIMING_RULES, values) as Values, strict: true, defaults: { recheckMs: 60_000, checkTimeoutMs: 10_000, checkConcurrency: 16, coalesceMs: 50 } },
  "live client": {
    rules: { baseDelayMs: { min: 1, max: MAX_TIMER }, maxDelayMs: { min: 1, max: MAX_TIMER }, connectTimeoutMs: { min: 1, max: MAX_TIMER }, gapSpreadMs: { min: 0, max: MAX_TIMER }, minIntervalMs: { min: 0, max: MAX_TIMER } } satisfies SettingRules<Values>,
    read: (values) => ({ ...(client(values) as unknown as { timings: Values }).timings }), strict: false,
    defaults: { baseDelayMs: 1_000, maxDelayMs: 30_000, connectTimeoutMs: 15_000, gapSpreadMs: 1_000, minIntervalMs: 0 },
  },
}

describe.each(Object.entries(GROUPS))("the settings of %s", (_name, { rules, defaults, read, strict }) => {
  it("keep their defaults", () => {
    expect(read({})).toStrictEqual(defaults)
    expect(Object.keys(rules).sort()).toEqual(Object.keys(defaults).sort())
  })

  it.each(Object.entries(rules))("%s is used from its smallest to its largest value and refused outside", (name, { min, max }) => {
    for (const value of [min, max]) expect(read({ [name]: value })).toStrictEqual({ ...defaults, [name]: value })
    for (const value of [min - 1, max + 1, min + 0.5, Number.NaN, "1", null]) expect(() => read({ [name]: value }), String(value)).toThrow(new RegExp(`${name} must be a whole number from ${min} to ${max}.*Fix:`))
  })

  it.runIf(strict)("refuse a name that does not exist", () => {
    expect(() => read({ maxAttemps: 3 })).toThrow(/unknown setting "maxAttemps".*Fix:/)
  })
})

describe("the audit chainer's conflictRetries", () => {
  const chain = (options: object) => chainAuditRecords({ pendingScopes: async () => [] } as never, { activeKeyId: "k", key: async () => new Uint8Array(32) } as never, options)
  it("is a whole number from 0 to 100", async () => {
    for (const conflictRetries of [undefined, 0, 100]) await expect(chain({ conflictRetries })).resolves.toMatchObject({ linked: 0 })
    for (const conflictRetries of [-1, 101, 1.5, Number.NaN]) await expect(chain({ conflictRetries })).rejects.toThrow(/conflictRetries must be a whole number from 0 to 100 \(default 5\).*Fix:/)
  })
})
