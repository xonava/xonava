import { describe, expect, it } from "vitest"
import { bindAbacSecurityDigest, Predicate, type NormalizedAbacPolicy } from "@xonava/core/domain"
import { expectAbacDecision } from "../src/abac-contracts"

const NO_CONDITIONS = { version: 2 as const, systemScope: { logic: "AND" as const, conditions: [] }, userFilters: { logic: "AND" as const, conditions: [] } }

function policy(id: string, over: Partial<Pick<NormalizedAbacPolicy, "effect" | "priority" | "compiledConditions">> & { write?: string[] } = {}): NormalizedAbacPolicy {
  return {
    source: { policyId: id, scopeType: "role" },
    moduleKey: "tenant.records",
    effect: over.effect ?? "allow",
    priority: over.priority ?? 10,
    payload: { actions: ["read", "update"], capabilities: [], conditions: NO_CONDITIONS, ...(over.write ? { fieldAccess: { write: over.write } } : {}) },
    compiledConditions: over.compiledConditions ?? Predicate.alwaysTrue(),
  } as NormalizedAbacPolicy
}

const bundle = (policies: NormalizedAbacPolicy[]) =>
  bindAbacSecurityDigest({ mode: "tenant", moduleKey: "tenant.records", policies, context: { tenantId: "t1" }, defaultEffect: "deny", fieldCatalog: {} })

function message(fn: () => unknown): string {
  try {
    fn()
  } catch (error) {
    return (error as Error).message
  }
  throw new Error("expected a throw")
}

describe("expectAbacDecision", () => {
  it("returns the explanation when every expectation holds", async () => {
    const b = await bundle([policy("owner", { compiledConditions: Predicate.eq("ownerId", "u1"), write: ["name"] }), policy("deny-low", { effect: "deny", priority: 1 })])
    const explanation = expectAbacDecision({ bundle: b, action: "read", record: { ownerId: "u1" } }, { allowed: true, decidingPolicyIds: ["owner"] })
    expect(explanation.allowed).toBe(true)
    expectAbacDecision({ bundle: b, action: "update", existing: { ownerId: "u1" }, record: { ownerId: "u1", name: "a", secret: 1 } }, { allowed: false, refusal: "ABAC_FIELD_WRITE_DENIED", refusedFields: ["secret", "ownerId"], decidingPolicyIds: ["owner", "owner"] })
    expectAbacDecision({ bundle: b, action: "read", record: { ownerId: "u2" } }, { allowed: false, refusal: "DENY_POLICY_MATCHED", decidingPolicyIds: ["deny-low"] })
  })

  it("reports each mismatch with the formatted explanation", async () => {
    const b = await bundle([policy("deny", { effect: "deny" })])
    const text = message(() => expectAbacDecision({ bundle: b, action: "read", record: {} }, { allowed: true, refusal: "NO_POLICY_MATCHED", decidingPolicyIds: ["other"], refusedFields: ["x"] }))
    expect(text).toBe([
      "ABAC decision did not match: expected allowed, got refused; expected refusal NO_POLICY_MATCHED, got DENY_POLICY_MATCHED; expected deciding policies [other], got [deny]; expected refused fields [x], got []",
      "refused: read on tenant.records (DENY_POLICY_MATCHED)",
      "  record: deny (DENY_POLICY_MATCHED, tier 10)",
      "    [10] deny deny (role): matched, deciding",
    ].join("\n"))
  })

  it("reports a refusal expected of an allowed decision, and an unexpected refusal", async () => {
    const b = await bundle([policy("p")])
    expect(message(() => expectAbacDecision({ bundle: b, action: "read", record: {} }, { allowed: true, refusal: "X" }))).toMatch(/^ABAC decision did not match: expected refusal X, got none\n/)
    expect(message(() => expectAbacDecision({ bundle: b, action: "read", record: {} }, { allowed: false }))).toMatch(/^ABAC decision did not match: expected refused, got allowed\n/)
    expect(message(() => expectAbacDecision({ bundle: b, action: "read", record: {} }, { allowed: true, decidingPolicyIds: [] }))).toMatch(/expected deciding policies \[\], got \[p\]/)
    expect(message(() => expectAbacDecision({ bundle: b, action: "read", record: {} }, { allowed: true, decidingPolicyIds: ["p", "q"] }))).toMatch(/expected deciding policies \[p, q\], got \[p\]/)
  })
})
