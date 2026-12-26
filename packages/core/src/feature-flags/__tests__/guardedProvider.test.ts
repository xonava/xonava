import { describe, expect, it, vi } from "vitest"
import { FrameworkCoreError, NotFoundError, UnavailableError, ValidationError } from "../../domain/errors"
import type { TelemetryEvent } from "../../telemetry/telemetry"
import { FEATURE_FLAG_EVALUATED_EVENT, emitFeatureFlagEvaluation } from "../evaluationTelemetry"
import type { FeatureFlagContext, FeatureFlagFact, FeatureFlagProvider } from "../featureFlags"
import { createGuardedFeatureFlagProvider } from "../guardedProvider"

const context: FeatureFlagContext = { scope: { kind: "tenant", tenantId: "t" }, principal: { id: "u", kind: "human" } }
const fact = (o: Record<string, unknown> = {}): FeatureFlagFact => ({ key: "k", value: true, reason: "STATIC", evaluatedAt: new Date(1000), ...o }) as FeatureFlagFact
const clockAt = (ms: number) => ({ now: () => new Date(ms) })
const events = () => { const seen: TelemetryEvent[] = []; return { seen, port: { emit: (e: TelemetryEvent) => { seen.push(e) } } } }
const provider = (fn: FeatureFlagProvider["evaluate"]): FeatureFlagProvider => ({ evaluate: fn })

describe("createGuardedFeatureFlagProvider", () => {
  it("returns a validated, immutable fact and emits success telemetry without the value", async () => {
    const t = events()
    const guarded = createGuardedFeatureFlagProvider(provider(async () => fact({ variant: "on", value: "secret-ish" })), { telemetry: t.port, clock: clockAt(5000) })
    const result = await guarded.evaluate("k", context)
    expect(result).toMatchObject({ key: "k", value: "secret-ish", variant: "on" })
    expect(t.seen).toHaveLength(1)
    expect(t.seen[0]).toMatchObject({ name: FEATURE_FLAG_EVALUATED_EVENT, severity: "debug", attributes: { flagKey: "k", outcome: "success", source: "native", valueType: "string", variant: "on", reason: "STATIC", durationMs: 0 } })
    expect(JSON.stringify(t.seen)).not.toContain("secret-ish")
  })
  it("gives back a provider it already returned, so nothing is checked or reported twice, and wraps every other", async () => {
    const t = events()
    const guarded = createGuardedFeatureFlagProvider(provider(async () => fact()), { telemetry: t.port })
    const again = createGuardedFeatureFlagProvider(guarded, { telemetry: t.port })
    expect(again).toBe(guarded)
    await again.evaluate("k", context)
    expect(t.seen).toHaveLength(1)
    // A copy was not returned by the guard, so it is wrapped like any provider.
    const copy = { ...guarded }
    expect(createGuardedFeatureFlagProvider(copy)).not.toBe(copy)
  })
  it("passes the validated context, not the caller's object", async () => {
    let seen: FeatureFlagContext | undefined
    const guarded = createGuardedFeatureFlagProvider(provider(async (_k, c) => { seen = c; return fact() }))
    await guarded.evaluate("k", { ...context, extra: 1 } as never)
    expect(seen).toEqual(context)
    expect(Object.isFrozen(seen)).toBe(true)
  })
  it("refuses bad keys and contexts before calling the provider", async () => {
    const evaluate = vi.fn(async () => fact())
    const guarded = createGuardedFeatureFlagProvider(provider(evaluate))
    for (const key of ["", " ", 5, "k".repeat(257)]) await expect(guarded.evaluate(key as never, context)).rejects.toBeInstanceOf(ValidationError)
    await expect(guarded.evaluate("k", { scope: { kind: "tenant" } } as never)).rejects.toBeInstanceOf(ValidationError)
    expect(evaluate).not.toHaveBeenCalled()
  })
  it("refuses invalid facts and a key mismatch with the existing message", async () => {
    for (const bad of [fact({ value: Number.NaN }), fact({ value: {} }), fact({ key: "other" }), fact({ reason: " " }), fact({ evaluatedAt: new Date(Number.NaN) }), fact({ expiresAt: new Date(1000) }), null, "x"]) {
      await expect(createGuardedFeatureFlagProvider(provider(async () => bad as never)).evaluate("k", context)).rejects.toThrow("Feature flag provider returned an invalid fact.")
    }
  })
  it("rethrows framework errors unchanged and wraps anything else as UnavailableError", async () => {
    const notFound = new NotFoundError("gone")
    await expect(createGuardedFeatureFlagProvider(provider(async () => { throw notFound })).evaluate("k", context)).rejects.toBe(notFound)
    const cause = new Error("vendor says hunter2")
    const wrapped = await createGuardedFeatureFlagProvider(provider(async () => { throw cause })).evaluate("k", context).catch((e: unknown) => e)
    expect(wrapped).toBeInstanceOf(UnavailableError)
    expect((wrapped as Error).message).toBe("Feature flag provider failed")
    expect((wrapped as Error).cause).toBe(cause)
    const text = await createGuardedFeatureFlagProvider(provider(() => { throw "text" })).evaluate("k", context).catch((e: unknown) => e)
    expect(text).toBeInstanceOf(UnavailableError)
  })
  it("emits an error event with the framework code, or UNKNOWN for a non-framework failure, and still throws", async () => {
    const t = events()
    await expect(createGuardedFeatureFlagProvider(provider(async () => { throw new NotFoundError() }), { telemetry: t.port, source: "openfeature" }).evaluate("k", context)).rejects.toBeInstanceOf(NotFoundError)
    expect(t.seen[0]).toMatchObject({ severity: "warn", attributes: { outcome: "error", errorCode: "NOT_FOUND", source: "openfeature" } })
    expect(Object.hasOwn(t.seen[0]!.attributes, "valueType")).toBe(false)
    await expect(createGuardedFeatureFlagProvider(provider(async () => fact()), { telemetry: t.port }).evaluate("", context)).rejects.toBeInstanceOf(ValidationError)
    expect(t.seen[1]).toMatchObject({ attributes: { flagKey: "", errorCode: "VALIDATION_ERROR" } })
    await expect(createGuardedFeatureFlagProvider(provider(async () => { throw new FrameworkCoreError("x", "UNAVAILABLE") }), { telemetry: t.port }).evaluate("k", context)).rejects.toBeInstanceOf(FrameworkCoreError)
  })
  it("re-evaluates an expired fact once and serves the fresh one", async () => {
    let calls = 0
    const guarded = createGuardedFeatureFlagProvider(provider(async () => (++calls === 1 ? fact({ expiresAt: new Date(2000) }) : fact({ evaluatedAt: new Date(2500), expiresAt: new Date(9000), value: false }))), { clock: clockAt(3000) })
    expect((await guarded.evaluate("k", context)).value).toBe(false)
    expect(calls).toBe(2)
  })
  it("refuses a fact that is still expired after the re-evaluation, and treats expiry at the instant as expired", async () => {
    let calls = 0
    const stale = createGuardedFeatureFlagProvider(provider(async () => { calls++; return fact({ expiresAt: new Date(2000) }) }), { clock: clockAt(3000) })
    await expect(stale.evaluate("k", context)).rejects.toThrow("Feature flag provider returned a stale fact")
    expect(calls).toBe(2)
    const edge = createGuardedFeatureFlagProvider(provider(async () => fact({ expiresAt: new Date(3000) })), { clock: clockAt(3000) })
    await expect(edge.evaluate("k", context)).rejects.toBeInstanceOf(UnavailableError)
    const live = createGuardedFeatureFlagProvider(provider(async () => fact({ expiresAt: new Date(3001) })), { clock: clockAt(3000) })
    await expect(live.evaluate("k", context)).resolves.toBeDefined()
  })
  it("measures duration on the injected clock", async () => {
    const t = events()
    let now = 100
    const guarded = createGuardedFeatureFlagProvider(provider(async () => { now = 140; return fact() }), { telemetry: t.port, clock: { now: () => new Date(now) } })
    await guarded.evaluate("k", context)
    expect(t.seen[0]!.attributes.durationMs).toBe(40)
  })
  it("a throwing or rejecting telemetry port never changes the result", async () => {
    for (const port of [{ emit: () => { throw new Error("x") } }, { emit: async () => { throw new Error("y") } }]) {
      await expect(createGuardedFeatureFlagProvider(provider(async () => fact()), { telemetry: port }).evaluate("k", context)).resolves.toMatchObject({ key: "k" })
    }
  })
})

describe("emitFeatureFlagEvaluation", () => {
  it("does nothing without a port, truncates long strings and drops non-finite durations", () => {
    emitFeatureFlagEvaluation(undefined, { flagKey: "k", outcome: "success", source: "native" })
    const t = events()
    emitFeatureFlagEvaluation(t.port, { flagKey: "k".repeat(300), outcome: "error", source: "openfeature", variant: "v".repeat(300), reason: "r".repeat(300), errorCode: "e".repeat(300), valueType: "number", durationMs: Number.NaN }, new Date(7))
    const e = t.seen[0]!
    expect(e.timestamp.getTime()).toBe(7)
    expect(e.attributes.flagKey).toHaveLength(256)
    expect(e.attributes.variant).toHaveLength(256)
    expect(e.attributes.reason).toHaveLength(256)
    expect(e.attributes.errorCode).toHaveLength(256)
    expect(Object.hasOwn(e.attributes, "durationMs")).toBe(false)
    emitFeatureFlagEvaluation(t.port, { flagKey: "k", outcome: "success", source: "native", durationMs: -5 })
    expect(t.seen[1]!.attributes.durationMs).toBe(0)
    expect(Object.keys(t.seen[1]!.attributes).sort()).toEqual(["durationMs", "flagKey", "outcome", "source"])
  })
})
