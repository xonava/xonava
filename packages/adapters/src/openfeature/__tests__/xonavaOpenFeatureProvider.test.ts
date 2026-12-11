import { ErrorCode } from "@openfeature/server-sdk"
import { describe, expect, it, vi } from "vitest"
import { NotFoundError, TimeoutError, UnavailableError } from "@xonava/core/domain"
import { toFlatFeatureFlagContext, type FeatureFlagFact, type FeatureFlagProvider } from "@xonava/core/feature-flags"
import { createXonavaOpenFeatureProvider } from "../index"
import { at, clientFor, context, fixedClock, nativeProvider, recorder } from "./support"

const flat = () => toFlatFeatureFlagContext(context())
const fact = (o: Record<string, unknown> = {}): FeatureFlagFact => ({ key: "k", value: true, reason: "STATIC", evaluatedAt: at, ...o }) as FeatureFlagFact
const of = (evaluate: FeatureFlagProvider["evaluate"], extra: Record<string, unknown> = {}) => createXonavaOpenFeatureProvider({ provider: { evaluate }, clock: fixedClock, ...extra })

describe("createXonavaOpenFeatureProvider", () => {
  it("is a server provider named xonava", () => {
    const provider = of(async () => fact())
    expect(provider.metadata.name).toBe("xonava")
    expect(provider.runsOn).toBe("server")
    expect(createXonavaOpenFeatureProvider({ provider: nativeProvider(), name: "mine" }).metadata.name).toBe("mine")
  })
  it("resolves each scalar type with variant, reason and timestamps", async () => {
    const provider = of(async (key) => fact({ key, value: key === "b" ? true : key === "s" ? "x" : 4, variant: "v", expiresAt: new Date(at.getTime() + 1000), reason: "TARGETING_MATCH" }))
    const logger = console
    expect(await provider.resolveBooleanEvaluation("b", false, flat(), logger)).toEqual({ value: true, variant: "v", reason: "TARGETING_MATCH", flagMetadata: { evaluatedAt: at.toISOString(), expiresAt: new Date(at.getTime() + 1000).toISOString() } })
    expect((await provider.resolveStringEvaluation("s", "", flat(), logger)).value).toBe("x")
    expect((await provider.resolveNumberEvaluation("n", 0, flat(), logger)).value).toBe(4)
    expect(Object.hasOwn(await of(async () => fact()).resolveBooleanEvaluation("k", false, flat(), logger), "variant")).toBe(false)
    expect((await of(async () => fact()).resolveBooleanEvaluation("k", false, flat(), logger)).flagMetadata).toEqual({ evaluatedAt: at.toISOString() })
  })
  it("hands the native provider the context decoded from the flat form", async () => {
    let seen: unknown
    await of(async (_k, c) => { seen = c; return fact() }).resolveBooleanEvaluation("k", false, flat(), console)
    expect(seen).toEqual(context())
  })
  it("resolves through a real OpenFeature client, with the client's default never leaking in on failure", async () => {
    const client = await clientFor(createXonavaOpenFeatureProvider({ provider: nativeProvider() }))
    expect(await client.getBooleanValue("checkout.new", false, flat())).toBe(true)
    expect(await client.getStringDetails("ui.theme", "light", flat())).toMatchObject({ value: "dark", variant: "dark", reason: "STATIC" })
    const missing = await client.getBooleanDetails("absent", true, flat())
    expect(missing).toMatchObject({ value: true, reason: "ERROR", errorCode: ErrorCode.GENERAL })
  })
  it("maps errors to OpenFeature codes with fixed messages", async () => {
    const code = async (evaluate: FeatureFlagProvider["evaluate"], ctx: Record<string, unknown> = flat(), key = "k") => {
      const client = await clientFor(of(evaluate))
      return client.getBooleanDetails(key, false, ctx as never)
    }
    expect(await code(async () => { throw new NotFoundError("x") })).toMatchObject({ errorCode: ErrorCode.FLAG_NOT_FOUND })
    expect(await code(async () => fact({ value: Number.NaN }))).toMatchObject({ errorCode: ErrorCode.PARSE_ERROR })
    expect(await code(async () => fact({ key: "other" }))).toMatchObject({ errorCode: ErrorCode.PARSE_ERROR })
    expect(await code(async () => fact({ value: "str" }))).toMatchObject({ errorCode: ErrorCode.TYPE_MISMATCH, value: false })
    expect(await code(async () => fact(), {})).toMatchObject({ errorCode: ErrorCode.INVALID_CONTEXT })
    expect(await code(async () => fact(), { "xonava.scope.id": "forged" })).toMatchObject({ errorCode: ErrorCode.INVALID_CONTEXT })
    expect(await code(async () => fact(), flat(), " ")).toMatchObject({ errorCode: ErrorCode.FLAG_NOT_FOUND })
    for (const error of [new UnavailableError("secret-host"), new TimeoutError(), new Error("raw secret"), "text"]) {
      const result = await code(async () => { throw error })
      expect(result).toMatchObject({ errorCode: ErrorCode.GENERAL, errorMessage: "Feature flag evaluation failed" })
    }
  })
  it("re-evaluates a stale fact and refuses one that stays stale", async () => {
    let calls = 0
    const staleThenFresh = of(async () => (++calls === 1 ? fact({ expiresAt: new Date(at.getTime() - 1) , evaluatedAt: new Date(at.getTime() - 10) }) : fact({ variant: "fresh" })))
    expect((await staleThenFresh.resolveBooleanEvaluation("k", false, flat(), console)).variant).toBe("fresh")
    const alwaysStale = of(async () => fact({ expiresAt: new Date(at.getTime() - 1), evaluatedAt: new Date(at.getTime() - 10) }))
    await expect(alwaysStale.resolveBooleanEvaluation("k", false, flat(), console)).rejects.toMatchObject({ code: ErrorCode.GENERAL })
  })
  it("refuses object evaluation without consulting the source", async () => {
    const evaluate = vi.fn(async () => fact())
    await expect(of(evaluate).resolveObjectEvaluation("k", {}, flat(), console)).rejects.toMatchObject({ code: ErrorCode.TYPE_MISMATCH })
    expect(evaluate).not.toHaveBeenCalled()
  })
  it("emits telemetry from the guarded evaluation", async () => {
    const t = recorder()
    await of(async () => fact({ variant: "v" }), { telemetry: t.port }).resolveBooleanEvaluation("k", false, flat(), console)
    expect(t.seen[0]).toMatchObject({ attributes: { flagKey: "k", outcome: "success", source: "openfeature", variant: "v" } })
  })
  it("does not trust a client-supplied inherited scope", async () => {
    const inherited = Object.create(flat()) as Record<string, unknown>
    await expect(of(async () => fact()).resolveBooleanEvaluation("k", false, inherited as never, console)).rejects.toMatchObject({ code: ErrorCode.INVALID_CONTEXT })
  })
  it("a throwing key getter or hostile context object still fails closed", async () => {
    const hostile = new Proxy({}, { get() { throw new Error("boom") }, has() { throw new Error("boom") }, ownKeys() { throw new Error("boom") }, getOwnPropertyDescriptor() { throw new Error("boom") } })
    await expect(of(async () => fact()).resolveBooleanEvaluation("k", false, hostile as never, console)).rejects.toMatchObject({ code: ErrorCode.INVALID_CONTEXT })
  })
})
