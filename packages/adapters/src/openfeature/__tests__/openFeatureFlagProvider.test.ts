import { ErrorCode } from "@openfeature/server-sdk"
import { describe, expect, it, vi } from "vitest"
import { FrameworkCoreError, NotFoundError, TimeoutError, UnavailableError, ValidationError } from "@xonava/core/domain"
import { createOpenFeatureFlagProvider, type OpenFeatureEvaluationClient } from "../index"
import { at, context, detailsOf, fixedClock, recorder, tenant } from "./support"

const flags = { b: { type: "boolean", default: false }, s: { type: "string", default: "d" }, n: { type: "number", default: 7 } } as const
type Fn = (key: string, def: never, ctx: never) => Promise<unknown>
const fakeClient = (b: Fn, s: Fn = b, n: Fn = b): OpenFeatureEvaluationClient => ({ getBooleanDetails: b, getStringDetails: s, getNumberDetails: n }) as unknown as OpenFeatureEvaluationClient
const clientReturning = (result: unknown): OpenFeatureEvaluationClient => fakeClient(async () => result)
const make = (client: OpenFeatureEvaluationClient, extra: Record<string, unknown> = {}) => createOpenFeatureFlagProvider({ client, flags, clock: fixedClock, ...extra })

describe("createOpenFeatureFlagProvider", () => {
  it("evaluates each declared type with the flat context and the declared default", async () => {
    const calls: unknown[][] = []
    const client = fakeClient(async (...a) => { calls.push(["b", ...a]); return detailsOf({ value: true, variant: "on", reason: "TARGETING_MATCH" }) }, async (...a) => { calls.push(["s", ...a]); return detailsOf({ value: "x", reason: "STATIC" }) }, async (...a) => { calls.push(["n", ...a]); return detailsOf({ value: 3 }) })
    const provider = make(client)
    expect(await provider.evaluate("b", context())).toEqual({ key: "b", value: true, variant: "on", reason: "TARGETING_MATCH", evaluatedAt: at })
    expect(await provider.evaluate("s", context())).toMatchObject({ key: "s", value: "x", reason: "STATIC" })
    expect(await provider.evaluate("n", context())).toMatchObject({ key: "n", value: 3, reason: "UNKNOWN" })
    expect(calls.map((c) => [c[0], c[1], c[2]])).toEqual([["b", "b", false], ["s", "s", "d"], ["n", "n", 7]])
    expect(calls[0]![3]).toMatchObject({ targetingKey: "u-1", plan: "pro", "xonava.scope.kind": "tenant", "xonava.scope.key": "t-1", "xonava.principal.kind": "human" })
  })
  it("refuses an undeclared key (including inherited names) without calling the client", async () => {
    const client = clientReturning(detailsOf({ value: true }))
    const spy = vi.spyOn(client, "getBooleanDetails")
    const provider = make(client)
    for (const key of ["nope", "toString", "__proto__", "constructor"]) await expect(provider.evaluate(key, context())).rejects.toBeInstanceOf(NotFoundError)
    expect(spy).not.toHaveBeenCalled()
  })
  it("validates declarations and options at construction", () => {
    for (const bad of [{ x: { type: "boolean", default: "no" } }, { x: { type: "object", default: {} } }, { x: null }, { x: { type: "number", default: "1" } }]) expect(() => createOpenFeatureFlagProvider({ client: clientReturning(null), flags: bad as never })).toThrow(ValidationError)
    expect(() => make(clientReturning(null), { missing: "ignore" })).toThrow(ValidationError)
    for (const ttlMs of [0, -1, 1.5, Number.NaN]) expect(() => make(clientReturning(null), { ttlMs })).toThrow(ValidationError)
  })
  it("snapshots the declarations", async () => {
    const mutable: Record<string, { type: "boolean"; default: boolean }> = { b: { type: "boolean", default: false } }
    const provider = createOpenFeatureFlagProvider({ client: clientReturning(detailsOf({ value: true })), flags: mutable, clock: fixedClock })
    delete mutable.b
    await expect(provider.evaluate("b", context())).resolves.toMatchObject({ value: true })
  })
  it("maps each OpenFeature error code to the framework's error", async () => {
    const expected: [ErrorCode, new (...a: never[]) => FrameworkCoreError][] = [
      [ErrorCode.TYPE_MISMATCH, ValidationError], [ErrorCode.PARSE_ERROR, ValidationError], [ErrorCode.INVALID_CONTEXT, ValidationError], [ErrorCode.TARGETING_KEY_MISSING, ValidationError],
      [ErrorCode.FLAG_NOT_FOUND, NotFoundError], [ErrorCode.PROVIDER_NOT_READY, UnavailableError], [ErrorCode.PROVIDER_FATAL, UnavailableError], [ErrorCode.GENERAL, UnavailableError],
    ]
    for (const [errorCode, type] of expected) {
      const provider = make(clientReturning(detailsOf({ value: false, reason: "ERROR", errorCode, errorMessage: "leaky detail" })))
      const error = await provider.evaluate("b", context()).catch((e: unknown) => e)
      expect(error).toBeInstanceOf(type)
      expect((error as Error).message).not.toContain("leaky")
    }
    await expect(make(clientReturning(detailsOf({ value: false, errorCode: "WHO_KNOWS" as ErrorCode }))).evaluate("b", context())).rejects.toBeInstanceOf(UnavailableError)
  })
  it("treats reason ERROR without a code, and a vendor default, as a failure rather than an answer", async () => {
    await expect(make(clientReturning(detailsOf({ value: false, reason: "ERROR" }))).evaluate("b", context())).rejects.toBeInstanceOf(UnavailableError)
  })
  it("serves the declared default for FLAG_NOT_FOUND only when asked to, and nothing else", async () => {
    const notFound = clientReturning(detailsOf({ value: 7, reason: "ERROR", errorCode: ErrorCode.FLAG_NOT_FOUND }))
    await expect(make(notFound, { missing: "default" }).evaluate("n", context())).resolves.toEqual({ key: "n", value: 7, reason: "DEFAULT", evaluatedAt: at })
    await expect(make(notFound, { missing: "fail" }).evaluate("n", context())).rejects.toBeInstanceOf(NotFoundError)
    await expect(make(notFound, { missing: "default", ttlMs: 1000 }).evaluate("n", context())).resolves.toMatchObject({ expiresAt: new Date(at.getTime() + 1000) })
    const typeMismatch = clientReturning(detailsOf({ value: 7, reason: "ERROR", errorCode: ErrorCode.TYPE_MISMATCH }))
    await expect(make(typeMismatch, { missing: "default" }).evaluate("n", context())).rejects.toBeInstanceOf(ValidationError)
  })
  it("stamps expiry from ttlMs and the injected clock", async () => {
    const fact = await make(clientReturning(detailsOf({ value: true })), { ttlMs: 500 }).evaluate("b", context())
    expect(fact.expiresAt).toEqual(new Date(at.getTime() + 500))
    expect((await make(clientReturning(detailsOf({ value: true }))).evaluate("b", context())).expiresAt).toBeUndefined()
  })
  it("refuses an invalid context without calling the client", async () => {
    const client = clientReturning(detailsOf({ value: true }))
    const spy = vi.spyOn(client, "getBooleanDetails")
    await expect(make(client).evaluate("b", { scope: tenant, attributes: { targetingKey: "forged" } })).rejects.toBeInstanceOf(ValidationError)
    expect(spy).not.toHaveBeenCalled()
  })
  it("emits telemetry with source openfeature and no value", async () => {
    const t = recorder()
    await make(clientReturning(detailsOf({ value: "very-private", variant: "v1", reason: "SPLIT" })), { telemetry: t.port }).evaluate("s", context())
    expect(t.seen[0]).toMatchObject({ name: "feature_flag.evaluated", attributes: { flagKey: "s", outcome: "success", source: "openfeature", valueType: "string", variant: "v1", reason: "SPLIT" } })
    expect(JSON.stringify(t.seen)).not.toContain("very-private")
    await make(clientReturning(detailsOf({ value: "", errorCode: ErrorCode.GENERAL })), { telemetry: t.port }).evaluate("s", context()).catch(() => undefined)
    expect(t.seen[1]).toMatchObject({ severity: "warn", attributes: { outcome: "error", errorCode: "UNAVAILABLE" } })
  })
})
