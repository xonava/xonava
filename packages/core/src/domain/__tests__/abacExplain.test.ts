import { describe, expect, it } from "vitest"
import { bindAbacSecurityDigest } from "../abacBundleIntegrity"
import { explainAbacDecision, formatAbacExplanation } from "../abacExplain"
import { Predicate, type PredicateNode } from "../predicate"
import type { AbacPolicyBundle, NormalizedAbacPolicy } from "../abacTypes"

const MODULE = "tenant.records"
const NO_CONDITIONS = { version: 2 as const, systemScope: { logic: "AND" as const, conditions: [] }, userFilters: { logic: "AND" as const, conditions: [] } }

function policy(id: string, over: { effect?: "allow" | "deny"; priority?: number; actions?: string[]; when?: PredicateNode; read?: Record<string, "allow" | "omit" | "mask">; write?: string[]; module?: string; scopeRefId?: string | null } = {}): NormalizedAbacPolicy {
  const fieldAccess = over.read !== undefined || over.write !== undefined ? { ...(over.read ? { read: over.read } : {}), ...(over.write ? { write: over.write } : {}) } : undefined
  return {
    source: { policyId: id, scopeType: "role", ...(over.scopeRefId !== undefined ? { scopeRefId: over.scopeRefId } : {}) },
    moduleKey: over.module ?? MODULE,
    effect: over.effect ?? "allow",
    priority: over.priority ?? 10,
    payload: { actions: over.actions ?? ["read", "update", "delete", "create"], capabilities: [], conditions: NO_CONDITIONS, ...(fieldAccess ? { fieldAccess } : {}) },
    compiledConditions: over.when ?? Predicate.alwaysTrue(),
  } as NormalizedAbacPolicy
}

function bundle(policies: NormalizedAbacPolicy[], extra: Partial<AbacPolicyBundle> = {}) {
  return bindAbacSecurityDigest({ mode: "tenant", moduleKey: MODULE, policies, context: { tenantId: "t1" }, defaultEffect: "deny", fieldCatalog: {}, ...extra })
}

const outcomes = (explanation: ReturnType<typeof explainAbacDecision>, index = 0) =>
  explanation.decisions[index]!.policies.map(p => `${p.policyId}:${p.outcome}${p.deciding ? "*" : ""}`)

describe("explainAbacDecision on a record", () => {
  it("names the deciding tier and marks higher, deciding and shadowed policies", async () => {
    const b = await bundle([
      policy("top-miss", { priority: 30, when: Predicate.eq("ownerId", "someone-else") }),
      policy("owner", { priority: 20, when: Predicate.eq("ownerId", "u1") }),
      policy("tie-miss", { priority: 20, effect: "deny", when: Predicate.eq("status", "locked") }),
      policy("fallback", { priority: 5 }),
      policy("other-action", { actions: ["export"] }),
      policy("other-module", { module: "tenant.other" }),
    ])
    const explanation = explainAbacDecision({ bundle: b, action: "read", record: { ownerId: "u1", status: "open" } })
    expect(explanation.allowed).toBe(true)
    expect(explanation.refusal).toBeUndefined()
    expect(explanation.moduleKey).toBe(MODULE)
    expect(explanation.action).toBe("read")
    expect(explanation.decisions).toHaveLength(1)
    expect(explanation.decisions[0]).toMatchObject({ subject: "record", allowed: true, reasonCode: "ALLOW_POLICY_MATCHED", priority: 20 })
    expect(outcomes(explanation)).toEqual(["top-miss:not-matched", "owner:matched*", "tie-miss:not-matched", "fallback:shadowed"])
    expect(explanation.fieldRead).toEqual({})
    expect(explanation.refusedFields).toBeUndefined()
    expect(explanation.scope).toBeUndefined()
  })

  it("reports a deny, an unknown deny and an unknown-only allow tier", async () => {
    const denied = await bundle([policy("allow"), policy("deny", { effect: "deny" })])
    const explanation = explainAbacDecision({ bundle: denied, action: "read", record: {} })
    expect(explanation).toMatchObject({ allowed: false, refusal: "DENY_POLICY_MATCHED" })
    expect(outcomes(explanation)).toEqual(["allow:matched", "deny:matched*"])

    const unknownDeny = await bundle([policy("allow"), policy("unknown-deny", { effect: "deny", when: Predicate.eq("ownerId", "u1") })])
    expect(outcomes(explainAbacDecision({ bundle: unknownDeny, action: "read", record: { ownerId: null } }))).toEqual(["allow:matched", "unknown-deny:unknown*"])

    const unknownAllow = await bundle([policy("unknown-allow", { priority: 20, when: Predicate.eq("ownerId", "u1") }), policy("low", { priority: 5 })])
    const shadowing = explainAbacDecision({ bundle: unknownAllow, action: "read", record: { ownerId: null } })
    expect(shadowing).toMatchObject({ allowed: false, refusal: "NO_POLICY_MATCHED" })
    expect(shadowing.decisions[0]!.priority).toBe(20)
    expect(outcomes(shadowing)).toEqual(["unknown-allow:unknown", "low:shadowed"])
  })

  it("reports no relevant policy and no matching policy without a tier", async () => {
    const none = explainAbacDecision({ bundle: await bundle([policy("export-only", { actions: ["export"] })]), action: "read", record: {} })
    expect(none).toMatchObject({ allowed: false, refusal: "NO_RELEVANT_POLICY" })
    expect(none.decisions[0]!.policies).toEqual([])
    expect(none.decisions[0]!.priority).toBeUndefined()
    const miss = explainAbacDecision({ bundle: await bundle([policy("miss", { when: Predicate.eq("ownerId", "u2") })]), action: "read", record: { ownerId: "u1" } })
    expect(miss).toMatchObject({ allowed: false, refusal: "NO_POLICY_MATCHED" })
    expect(miss.decisions[0]!.priority).toBeUndefined()
    expect(outcomes(miss)).toEqual(["miss:not-matched"])
  })

  it("describes each policy with its source, effect, priority and conditions", async () => {
    const when = Predicate.eq("ownerId", "u1")
    const explanation = explainAbacDecision({ bundle: await bundle([policy("p", { when, scopeRefId: "role-7" }), policy("q", { priority: 9, scopeRefId: null })]), action: "read", record: { ownerId: "u1" } })
    expect(explanation.decisions[0]!.policies).toEqual([
      { policyId: "p", effect: "allow", priority: 10, scopeType: "role", scopeRefId: "role-7", outcome: "matched", deciding: true, conditions: when },
      { policyId: "q", effect: "allow", priority: 9, scopeType: "role", scopeRefId: null, outcome: "shadowed", deciding: false, conditions: Predicate.alwaysTrue() },
    ])
    const plain = explainAbacDecision({ bundle: await bundle([policy("r")]), action: "read", record: {} })
    expect(Object.hasOwn(plain.decisions[0]!.policies[0]!, "scopeRefId")).toBe(false)
  })

  it("returns the field read plan for read only, and explains other actions as reads when write is false", async () => {
    const b = await bundle([policy("masked", { read: { name: "mask", ssn: "omit" } })])
    expect(explainAbacDecision({ bundle: b, action: "read", record: { name: "Ada", ssn: "1" } }).fieldRead).toEqual({ "*": "omit", name: "mask", ssn: "omit" })
    const asRead = explainAbacDecision({ bundle: b, action: "update", record: {}, write: false })
    expect(asRead.decisions[0]!.subject).toBe("record")
    expect(asRead.fieldRead).toBeUndefined()
    expect(asRead.refusedFields).toBeUndefined()
  })
})

describe("explainAbacDecision on a collection", () => {
  it("returns the enforced scope and classifies each policy without a record", async () => {
    const owner = Predicate.eq("ownerId", "u1")
    const b = await bundle([policy("owner", { when: owner }), policy("always", { priority: 5 }), policy("never", { priority: 1, when: Predicate.alwaysFalse() })])
    const explanation = explainAbacDecision({ bundle: b, action: "read" })
    expect(explanation.allowed).toBe(true)
    expect(explanation.refusal).toBeUndefined()
    expect(explanation.scope).toBeDefined()
    expect(explanation.decisions).toEqual([{ subject: "collection", allowed: true, reasonCode: "ACTION_SCOPE_AVAILABLE", policies: expect.any(Array) as unknown }])
    expect(outcomes(explanation)).toEqual(["owner:conditional", "always:unconditional", "never:never"])
    expect(explanation.fieldRead).toBeUndefined()
  })

  it("explains a refused collection", async () => {
    const explanation = explainAbacDecision({ bundle: await bundle([policy("deny-all", { effect: "deny" })]), action: "read" })
    expect(explanation).toMatchObject({ allowed: false, refusal: "STATICALLY_DENIED" })
    const noAllow = explainAbacDecision({ bundle: await bundle([]), action: "read" })
    expect(noAllow).toMatchObject({ allowed: false, refusal: "STATICALLY_DENIED" })
  })
})

describe("explainAbacDecision on a write", () => {
  it("explains both images of an update and the refused fields", async () => {
    const b = await bundle([policy("editor", { write: ["name"], when: Predicate.eq("status", "open") })])
    const explanation = explainAbacDecision({ bundle: b, action: "update", existing: { status: "open", name: "a" }, record: { status: "open", name: "b", owner: "x" }, changedFields: ["name", "owner"] })
    expect(explanation.allowed).toBe(false)
    expect(explanation.refusal).toBe("ABAC_FIELD_WRITE_DENIED")
    expect(explanation.refusedFields).toEqual(["owner"])
    expect(explanation.decisions.map(d => [d.subject, d.allowed])).toEqual([["pre-image", true], ["post-image", true]])
  })

  it("refuses a write whose post-image escapes the policy", async () => {
    const b = await bundle([policy("open-only", { when: Predicate.eq("status", "open") })])
    const explanation = explainAbacDecision({ bundle: b, action: "update", existing: { status: "open" }, record: { status: "closed" }, changedFields: ["status"] })
    expect(explanation).toMatchObject({ allowed: false, refusal: "NO_POLICY_MATCHED_RECORD", refusedFields: [] })
    expect(explanation.decisions.map(d => d.allowed)).toEqual([true, false])
  })

  it("allows a write, uses every record key without changedFields, and skips field checks for delete", async () => {
    const b = await bundle([policy("names", { write: ["name"] })])
    expect(explainAbacDecision({ bundle: b, action: "create", record: { name: "a" } })).toMatchObject({ allowed: true, refusedFields: [] })
    expect(explainAbacDecision({ bundle: b, action: "create", record: { name: "a", other: 1 } })).toMatchObject({ allowed: false, refusedFields: ["other"] })
    const deletion = explainAbacDecision({ bundle: b, action: "delete", record: { other: 1 } })
    expect(deletion).toMatchObject({ allowed: true, refusedFields: [] })
    expect(deletion.decisions[0]!.subject).toBe("record")
  })

  it("reports a non-canonical date as VALIDATION_ERROR", async () => {
    const b = await bundle([policy("all")], { fieldCatalog: { due: { key: "due", type: "date", operators: ["eq"] } } as never })
    expect(explainAbacDecision({ bundle: b, action: "create", record: { due: "2024-01-01T00:00:00Z" } })).toMatchObject({ allowed: false, refusal: "VALIDATION_ERROR" })
    expect(explainAbacDecision({ bundle: b, action: "create", record: { due: "2024-01-01" } }).allowed).toBe(true)
  })

  it("treats every action but read as a write by default, and write: true forces it", async () => {
    const b = await bundle([policy("p", { actions: ["approve", "read"] })])
    expect(explainAbacDecision({ bundle: b, action: "approve", record: {} }).refusedFields).toEqual([])
    expect(explainAbacDecision({ bundle: b, action: "read", record: {}, write: true }).decisions[0]!.subject).toBe("record")
    expect(explainAbacDecision({ bundle: b, action: "read", record: {}, write: true }).refusedFields).toEqual([])
  })

  it("does not change or keep the caller's changedFields", async () => {
    const changed = ["name"]
    explainAbacDecision({ bundle: await bundle([policy("p")]), action: "update", record: { name: "a" }, changedFields: changed })
    expect(changed).toEqual(["name"])
  })
})

describe("explainAbacDecision guarantees", () => {
  it("refuses an unverified bundle on every path", () => {
    const unverified = { mode: "tenant", moduleKey: MODULE, policies: [policy("p")], context: {}, defaultEffect: "deny", fieldCatalog: {} } as AbacPolicyBundle
    expect(() => explainAbacDecision({ bundle: unverified, action: "read" })).toThrow("verified")
    expect(() => explainAbacDecision({ bundle: unverified, action: "read", record: {} })).toThrow("verified")
    expect(() => explainAbacDecision({ bundle: unverified, action: "update", record: {} })).toThrow("verified")
  })

  it("lists relevant policies highest priority first, whatever the bundle order", async () => {
    const b = await bundle([policy("low", { priority: 1 }), policy("high", { priority: 30 }), policy("mid", { priority: 10 })])
    expect(explainAbacDecision({ bundle: b, action: "read", record: {} }).decisions[0]!.policies.map(p => p.policyId)).toEqual(["high", "mid", "low"])
    expect(explainAbacDecision({ bundle: b, action: "read" }).decisions[0]!.policies.map(p => p.policyId)).toEqual(["high", "mid", "low"])
  })

  it("omits refusal and priority when they do not apply", async () => {
    const allowed = explainAbacDecision({ bundle: await bundle([policy("p")]), action: "update", record: {} })
    expect(Object.hasOwn(allowed, "refusal")).toBe(false)
    expect(Object.hasOwn(explainAbacDecision({ bundle: await bundle([policy("p")]), action: "read", record: {} }), "refusal")).toBe(false)
    expect(Object.hasOwn(explainAbacDecision({ bundle: await bundle([policy("p")]), action: "read" }), "refusal")).toBe(false)
    const none = explainAbacDecision({ bundle: await bundle([]), action: "read", record: {} })
    expect(Object.hasOwn(none.decisions[0]!, "priority")).toBe(false)
  })

  it("lets an unexpected error from a record propagate instead of reporting it as a refusal", async () => {
    const b = await bundle([policy("p", { when: Predicate.eq("ownerId", "u1") })])
    const hostile = Object.defineProperty({}, "ownerId", { enumerable: true, get() { throw new RangeError("record getter failed") } })
    expect(() => explainAbacDecision({ bundle: b, action: "update", record: hostile, changedFields: [] })).toThrow(RangeError)
    expect(() => explainAbacDecision({ bundle: b, action: "update", record: { ownerId: "u1" }, existing: hostile, changedFields: [] })).toThrow(RangeError)
  })

  it("lists inactive policies and freezes the explanation", async () => {
    const explanation = explainAbacDecision({ bundle: await bundle([policy("p")], { inactivePolicyIds: ["old-1", "old-2"] }), action: "read", record: {} })
    expect(explanation.inactivePolicyIds).toEqual(["old-1", "old-2"])
    expect(Object.isFrozen(explanation)).toBe(true)
    expect(Object.isFrozen(explanation.decisions)).toBe(true)
    expect(Object.isFrozen(explanation.decisions[0])).toBe(true)
    expect(Object.isFrozen(explanation.decisions[0]!.policies)).toBe(true)
    expect(Object.isFrozen(explanation.decisions[0]!.policies[0])).toBe(true)
    expect(Object.isFrozen(explanation.inactivePolicyIds)).toBe(true)
    expect(Object.isFrozen(explanation.fieldRead)).toBe(true)
    expect(explainAbacDecision({ bundle: await bundle([policy("p")]), action: "read", record: {} }).inactivePolicyIds).toEqual([])
    const write = explainAbacDecision({ bundle: await bundle([policy("p")]), action: "update", record: {} })
    expect(Object.isFrozen(write.refusedFields)).toBe(true)
    expect(Object.isFrozen(write.decisions)).toBe(true)
  })
})

describe("formatAbacExplanation", () => {
  it("renders a record decision", async () => {
    const b = await bundle([policy("owner", { priority: 20, when: Predicate.eq("ownerId", "u1"), read: { ssn: "omit" } }), policy("deny-low", { effect: "deny", priority: 5 })], { inactivePolicyIds: ["old"] })
    expect(formatAbacExplanation(explainAbacDecision({ bundle: b, action: "read", record: { ownerId: "u1" } }))).toBe([
      "allowed: read on tenant.records",
      "  record: allow (ALLOW_POLICY_MATCHED, tier 20)",
      "    [20] allow owner (role): matched, deciding",
      "    [5] deny deny-low (role): shadowed",
      "  field read: *=omit, ownerId=omit, ssn=omit",
      "  inactive policies: old",
    ].join("\n"))
  })

  it("renders a refused write and a collection scope", async () => {
    const b = await bundle([policy("names", { write: ["name"] })])
    expect(formatAbacExplanation(explainAbacDecision({ bundle: b, action: "update", existing: {}, record: { owner: 1 } }))).toBe([
      "refused: update on tenant.records (ABAC_FIELD_WRITE_DENIED)",
      "  pre-image: allow (ALLOW_POLICY_MATCHED, tier 10)",
      "    [10] allow names (role): matched, deciding",
      "  post-image: allow (ALLOW_POLICY_MATCHED, tier 10)",
      "    [10] allow names (role): matched, deciding",
      "  refused fields: owner",
    ].join("\n"))
    expect(formatAbacExplanation(explainAbacDecision({ bundle: b, action: "update", record: { name: "a" } }))).not.toContain("refused fields")
    expect(formatAbacExplanation(explainAbacDecision({ bundle: b, action: "create", record: { a: 1, b: 2 } }))).toContain("  refused fields: a, b")
    expect(formatAbacExplanation(explainAbacDecision({ bundle: await bundle([policy("p")], { inactivePolicyIds: ["x", "y"] }), action: "read", record: {} }))).toContain("  inactive policies: x, y")
    const empty = await bundle([])
    expect(formatAbacExplanation(explainAbacDecision({ bundle: empty, action: "read" }))).toBe([
      "refused: read on tenant.records (STATICALLY_DENIED)",
      "  collection: deny (STATICALLY_DENIED)",
      "    no relevant policy",
      `  scope: ${JSON.stringify(explainAbacDecision({ bundle: empty, action: "read" }).scope)}`,
    ].join("\n"))
    expect(formatAbacExplanation(explainAbacDecision({ bundle: b, action: "read", record: {} }))).not.toContain("field read")
  })
})
