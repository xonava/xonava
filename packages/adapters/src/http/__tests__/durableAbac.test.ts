import { describe, expect, it, vi } from "vitest"
import { ConfigurationError, Predicate, type PredicateNode } from "@xonava/core/domain"
import { ledgerEntity } from "../../../../core/src/persistence/__tests__/durableCodecFixtures"
import { withDurableAbacGuard } from "../durableAbac"
import type { FrameworkAdapterDeps } from "../../server"

const bundleOf = (...conditions: PredicateNode[]) => ({ policies: conditions.map((compiledConditions, index) => ({ source: { policyId: `p${index}` }, compiledConditions })) })
const depsFor = (bundle: unknown) => ({ marker: "kept", resolveAbacBundle: vi.fn(async () => bundle) }) as unknown as FrameworkAdapterDeps
const resolve = (deps: FrameworkAdapterDeps) => deps.resolveAbacBundle({} as never)

describe("withDurableAbacGuard", () => {
  it("returns the dependencies as they are for an entity without codec fields", () => {
    const deps = depsFor(null)
    expect(withDurableAbacGuard({ name: "plain", fields: { id: { type: "string" } } }, deps)).toBe(deps)
  })

  it("passes a bundle whose predicates the codecs preserve, and an absent bundle, and keeps the other dependencies", async () => {
    const bundle = bundleOf(Predicate.gte("price", "00000000000000000100"), Predicate.eq("cost", "EUR:5"), Predicate.isNull("tags"), Predicate.eq("label", "x"))
    const guarded = withDurableAbacGuard(ledgerEntity(), depsFor(bundle))
    expect(await resolve(guarded)).toBe(bundle)
    expect((guarded as unknown as { marker: string }).marker).toBe("kept")
    expect(await resolve(withDurableAbacGuard(ledgerEntity(), depsFor(null)))).toBeNull()
  })

  it("refuses a policy the codec cannot honour, on every resolution, with a ConfigurationError", async () => {
    for (const refused of [Predicate.eq("tags", "a"), Predicate.gt("cost", "EUR:1"), Predicate.contains("price", "1"), Predicate.in("tags", ["a"])]) {
      const guarded = withDurableAbacGuard(ledgerEntity(), depsFor(bundleOf(Predicate.eq("label", "ok"), refused)))
      await expect(resolve(guarded), JSON.stringify(refused)).rejects.toBeInstanceOf(ConfigurationError)
      await expect(resolve(guarded)).rejects.toBeInstanceOf(ConfigurationError)
    }
  })

  it("turns a literal that is not in the encoded form into a ConfigurationError that names the policy and not the value", async () => {
    const guarded = withDurableAbacGuard(ledgerEntity(), depsFor(bundleOf(Predicate.eq("price", "secret-literal"))))
    const error = await resolve(guarded).catch((caught: unknown) => caught)
    expect(error).toBeInstanceOf(ConfigurationError)
    expect((error as Error).message).toContain("p0")
    expect((error as Error).message).not.toContain("secret-literal")
  })
})
