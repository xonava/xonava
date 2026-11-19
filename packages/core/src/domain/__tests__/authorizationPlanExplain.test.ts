import { describe, expect, it } from "vitest"
import { createAbacAuthorizer } from "../abacAuthorizer"
import { bindAbacSecurityDigest } from "../abacBundleIntegrity"
import { evaluateAbacRecordAction } from "../abacDecision"
import { buildActionScope, buildCollectionAccessPredicate, buildScopeFromPolicies } from "../abacReadScope"
import { explainAuthorizationPlan, type AuthorizationPlanExplanation } from "../authorizationPlanExplain"
import { ForbiddenError } from "../errors"
import { evaluatePredicate } from "../evaluatePredicate"
import { projectResponseRecord } from "../fieldAccess"
import { Predicate, type PredicateNode } from "../predicate"
import type { AbacPolicyBundle, NormalizedAbacPolicy, VerifiedAbacPolicyBundle } from "../abacTypes"

const MODULE = "tenant.records"
const NO_CONDITIONS = { version: 2 as const, systemScope: { logic: "AND" as const, conditions: [] }, userFilters: { logic: "AND" as const, conditions: [] } }

function policy(id: string, over: { effect?: "allow" | "deny"; priority?: number; when?: PredicateNode; read?: Record<string, "allow" | "omit" | "mask"> } = {}): NormalizedAbacPolicy {
  return {
    source: { policyId: id, scopeType: "role", scopeRefId: "role-1" },
    moduleKey: MODULE,
    effect: over.effect ?? "allow",
    priority: over.priority ?? 10,
    payload: {
      actions: ["read"],
      capabilities: [],
      conditions: NO_CONDITIONS,
      ...(over.read !== undefined ? { fieldAccess: { read: over.read } } : {}),
    },
    compiledConditions: over.when ?? Predicate.alwaysTrue(),
  } as NormalizedAbacPolicy
}

function bundle(policies: NormalizedAbacPolicy[], extra: Partial<AbacPolicyBundle> = {}) {
  return bindAbacSecurityDigest({ mode: "tenant", moduleKey: MODULE, policies, context: { tenantId: "t1" }, defaultEffect: "deny", fieldCatalog: {}, ...extra })
}

const ROWS = [
  { tenantId: "t1", ownerId: "u1", status: "open", salary: 100, ssn: "123456789" },
  { tenantId: "t1", ownerId: "u2", status: "locked", salary: 50, ssn: "987654321" },
  { tenantId: "t2", ownerId: "u1", status: "open", salary: 1, ssn: "111111111" },
]

const ENTITY = {
  fields: {
    tenantId: { type: "string" },
    ownerId: { type: "string" },
    status: { type: "string" },
    salary: { type: "integer" },
    ssn: { type: "string" },
  },
} as unknown as Parameters<typeof projectResponseRecord>[0]["entity"]

const OPEN = Predicate.eq("status", "open")
const LOCKED = Predicate.eq("status", "locked")
const STRUCTURAL = Predicate.eq("tenantId", "t1")

interface Case {
  policies: NormalizedAbacPolicy[]
  extra?: Partial<AbacPolicyBundle>
  structuralScope?: PredicateNode
}

const CASES: Record<string, Case> = {
  "allow-only": { policies: [policy("open-rows", { when: OPEN }), policy("fallback", { priority: 5, when: Predicate.eq("ownerId", "u1") })] },
  "deny overrides allow": { policies: [policy("allow-all"), policy("deny-locked", { effect: "deny", priority: 20, when: LOCKED })] },
  conditional: { policies: [policy("owner", { when: Predicate.eq("ownerId", "u1") })] },
  "tenant scope": { policies: [policy("allow-all")], structuralScope: STRUCTURAL },
  unconditional: { policies: [policy("allow-all")] },
  "never beside a live allow": { policies: [policy("never", { when: Predicate.alwaysFalse() }), policy("open-rows", { when: OPEN })] },
  "inactive policies": { policies: [policy("open-rows", { when: OPEN })], extra: { inactivePolicyIds: ["retired"] } },
  "field deny shadowed by an unconditional allow": {
    policies: [policy("allow-all", { priority: 30 }), policy("deny-salary", { effect: "deny", priority: 5, read: { salary: "omit" } })],
  },
  "two field denies shadowed by an unconditional allow": {
    policies: [
      policy("allow-all", { priority: 30 }),
      policy("deny-salary", { effect: "deny", priority: 5, read: { salary: "omit" } }),
      policy("deny-ssn", { effect: "deny", priority: 3, read: { ssn: "mask" } }),
    ],
  },
  "field deny beside a same-priority mask": {
    policies: [
      policy("allow-all", { priority: 30 }),
      policy("deny-x", { effect: "deny", priority: 10, read: { salary: "omit" } }),
      policy("allow-x", { priority: 10, read: { salary: "mask" } }),
    ],
  },
  "field read allowlists at two priorities": {
    policies: [
      policy("narrow", { priority: 20, read: { status: "allow", ownerId: "allow", ssn: "mask" } }),
      policy("wide", { priority: 10, read: { salary: "mask", ssn: "allow" } }),
    ],
  },
}

function allowedOf(explanation: AuthorizationPlanExplanation): Extract<AuthorizationPlanExplanation, { allowed: true }> {
  if (!explanation.allowed) throw new Error(`expected an allowed plan, refused: ${explanation.refusal}`)
  return explanation
}

function scopeRestrictions(explanation: AuthorizationPlanExplanation) {
  return allowedOf(explanation).restrictions.filter(r => r.kind === "scope-grant" || r.kind === "scope-deny")
}

describe("explainAuthorizationPlan agrees with enforcement", () => {
  it.each(Object.entries(CASES))("%s: predicate, row admission and field plan equal what enforcement applies", async (_name, c) => {
    const verified = await bundle(c.policies, c.extra)
    const explanation = explainAuthorizationPlan({ bundle: verified, action: "read", ...(c.structuralScope ? { structuralScope: c.structuralScope } : {}) })
    const authorizer = createAbacAuthorizer(verified)

    if (!explanation.allowed) {
      expect(() => authorizer.assertCollectionAction("read")).toThrow(ForbiddenError)
      return
    }
    const enforcedScope = authorizer.assertCollectionAction("read").scope
    const enforced = c.structuralScope ? Predicate.and(c.structuralScope, enforcedScope) : Predicate.and(enforcedScope)
    expect(explanation.predicate).toEqual(enforced)

    for (const row of ROWS) {
      expect(evaluatePredicate(row, explanation.predicate)).toBe(evaluatePredicate(row, enforced))
      if (c.structuralScope === undefined) {
        // With no structural scope the predicate is the bare ABAC scope, which must admit exactly the rows a record read allows.
        expect(evaluatePredicate(row, explanation.predicate)).toBe(evaluateAbacRecordAction({ bundle: verified, action: "read", record: row }).allowed)
      }
    }

    expect(explanation.allowedFields.kind).toBe("static")
    if (explanation.allowedFields.kind === "static") {
      for (const row of ROWS) {
        expect(projectResponseRecord({ entity: ENTITY, record: row, overrides: explanation.allowedFields.overrides }))
          .toEqual(projectResponseRecord({ entity: ENTITY, record: row, overrides: authorizer.fieldReadPlan(row) }))
      }
    }
  })
})

describe("explainAuthorizationPlan field plan sources", () => {
  it("builds the field plan only from read policies of this module with a read map and a live condition", async () => {
    const withActions = (p: NormalizedAbacPolicy, actions: string[]) => ({ ...p, payload: { ...p.payload, actions } }) as NormalizedAbacPolicy
    // Each excluded policy is conditional, so wrongly including it would also make the plan row-dependent.
    const verified = await bundle([
      policy("allow-all"),
      withActions(policy("update-only", { priority: 20, when: LOCKED, read: { salary: "mask" } }), ["update"]),
      { ...policy("other-module", { priority: 20, when: LOCKED, read: { salary: "omit" } }), moduleKey: "tenant.other" } as NormalizedAbacPolicy,
      { ...policy("write-only", { priority: 20, when: LOCKED }), payload: { ...policy("x").payload, fieldAccess: { write: ["salary"] } } } as NormalizedAbacPolicy,
      policy("never-fields", { priority: 20, when: Predicate.alwaysFalse(), read: { salary: "mask" } }),
    ])
    const explanation = allowedOf(explainAuthorizationPlan({ bundle: verified, action: "read" }))
    expect(explanation.allowedFields).toEqual({ kind: "static", overrides: {} })
    expect(explanation.restrictions.some(r => r.kind === "field")).toBe(false)
  })

  it("attributes a field only to the policies that impose the restrictive mode, not a shadowed allow at the same priority", async () => {
    const verified = await bundle(CASES["field deny beside a same-priority mask"]!.policies)
    const explanation = allowedOf(explainAuthorizationPlan({ bundle: verified, action: "read" }))
    expect(explanation.restrictions).toContainEqual({ kind: "field", field: "salary", mode: "omit", priority: 10, policyIds: ["deny-x"] })
  })

  it("does not attribute a field to a policy that leaves it unnamed when another policy restricts it", async () => {
    const verified = await bundle(CASES["two field denies shadowed by an unconditional allow"]!.policies)
    const explanation = allowedOf(explainAuthorizationPlan({ bundle: verified, action: "read" }))
    const field = (name: string) => explanation.restrictions.find(r => r.kind === "field" && r.field === name)
    expect(field("salary")).toEqual({ kind: "field", field: "salary", mode: "omit", priority: 5, policyIds: ["deny-salary"] })
    expect(field("ssn")).toEqual({ kind: "field", field: "ssn", mode: "omit", priority: 3, policyIds: ["deny-ssn"] })
  })

  it("does not list a structural restriction when the caller supplies no structural scope", async () => {
    const verified = await bundle([policy("allow-all")])
    expect(allowedOf(explainAuthorizationPlan({ bundle: verified, action: "read" })).restrictions.some(r => r.kind === "structural-scope")).toBe(false)
  })

  it("attributes a field omitted by a shadowed field deny to that deny", async () => {
    const verified = await bundle(CASES["field deny shadowed by an unconditional allow"]!.policies)
    const explanation = allowedOf(explainAuthorizationPlan({ bundle: verified, action: "read" }))
    expect(explanation.restrictions).toContainEqual({ kind: "field", field: "salary", mode: "omit", priority: 5, policyIds: ["deny-salary"] })
    expect(explanation.restrictions.filter(r => r.kind === "field").flatMap(r => r.policyIds)).toEqual(["deny-salary"])
  })
})

describe("shared collection predicate builders", () => {
  it("builds the single-policy scope without a redundant wrapper", () => {
    expect(buildScopeFromPolicies([policy("open-rows", { when: OPEN })], "deny")).toEqual(
      Predicate.and(Predicate.alwaysTrue(), OPEN, Predicate.not(Predicate.alwaysFalse())),
    )
  })

  it("ANDs the structural scope, the action scope and an extra filter, in that order", () => {
    expect(buildCollectionAccessPredicate({ structuralScope: STRUCTURAL, actionScope: OPEN, extra: LOCKED })).toEqual(Predicate.and(STRUCTURAL, OPEN, LOCKED))
    expect(buildCollectionAccessPredicate({ structuralScope: STRUCTURAL })).toEqual(Predicate.and(STRUCTURAL))
    expect(buildCollectionAccessPredicate({ actionScope: OPEN })).toEqual(Predicate.and(OPEN))
    expect(buildCollectionAccessPredicate({})).toEqual(Predicate.and())
  })

  it("carries the cache scope key only when the bundle has one", async () => {
    const plain = await bundle([policy("allow-all")])
    expect(Object.hasOwn(buildActionScope({ bundle: plain, action: "read" }), "cacheScopeKey")).toBe(false)
    const keyed = await bundle([policy("allow-all")], { cacheScopeKey: "k1" })
    expect(buildActionScope({ bundle: keyed, action: "read" }).cacheScopeKey).toBe("k1")
  })
})

describe("explainAuthorizationPlan attribution", () => {
  it("attributes each scope grant and deny to its policy, in tier order", async () => {
    const verified = await bundle([
      policy("allow-open", { when: OPEN }),
      policy("deny-locked", { effect: "deny", priority: 20, when: LOCKED }),
      policy("allow-fallback", { priority: 5 }),
    ])
    expect(scopeRestrictions(explainAuthorizationPlan({ bundle: verified, action: "read" }))).toEqual([
      { kind: "scope-grant", policyIds: ["allow-open"], priority: 10, predicate: OPEN },
      { kind: "scope-deny", policyIds: ["deny-locked"], priority: 20, predicate: LOCKED },
      { kind: "scope-grant", policyIds: ["allow-fallback"], priority: 5, predicate: Predicate.alwaysTrue() },
    ])
  })

  it("does not attribute a policy shadowed by an unconditional higher tier", async () => {
    const verified = await bundle([
      policy("allow-all", { priority: 30 }),
      policy("deny-shadowed", { effect: "deny", priority: 5, when: LOCKED }),
      policy("allow-low", { priority: 5, when: OPEN }),
    ])
    const explanation = allowedOf(explainAuthorizationPlan({ bundle: verified, action: "read" }))
    expect(explanation.restrictions.flatMap(r => r.policyIds)).toEqual(["allow-all"])
    expect(explanation.predicate).toEqual(Predicate.and(createAbacAuthorizer(verified).assertCollectionAction("read").scope))
  })

  it("lists identical policies together as one restriction", async () => {
    const verified = await bundle([
      policy("allow-a", { when: OPEN }),
      policy("allow-b", { when: OPEN }),
      policy("fallback", { priority: 5 }),
    ])
    expect(scopeRestrictions(explainAuthorizationPlan({ bundle: verified, action: "read" }))).toEqual([
      { kind: "scope-grant", policyIds: ["allow-a", "allow-b"], priority: 10, predicate: OPEN },
      { kind: "scope-grant", policyIds: ["fallback"], priority: 5, predicate: Predicate.alwaysTrue() },
    ])
  })

  it("does not list identical policies that are shadowed by a higher tier", async () => {
    const verified = await bundle([
      policy("allow-all", { priority: 30 }),
      policy("shadow-a", { effect: "deny", priority: 5, when: LOCKED }),
      policy("shadow-b", { effect: "deny", priority: 5, when: LOCKED }),
    ])
    expect(allowedOf(explainAuthorizationPlan({ bundle: verified, action: "read" })).restrictions.flatMap(r => r.policyIds)).toEqual(["allow-all"])
  })

  it("refuses a bundle that is not deny-by-default, as enforcement does", async () => {
    const verified = await bundle([policy("allow-all")])
    const allowByDefault = { ...verified, defaultEffect: "allow" } as AbacPolicyBundle
    expect(() => explainAuthorizationPlan({ bundle: allowByDefault, action: "read" })).toThrow("ABAC bundle is not a verified production bundle")
    expect(() => createAbacAuthorizer(allowByDefault as unknown as VerifiedAbacPolicyBundle)).toThrow("ABAC bundle is not a verified production bundle")
  })

  it("builds an always-true scope for an allow default with no relevant policy, and always-false for deny", () => {
    expect(buildScopeFromPolicies([], "allow")).toEqual(Predicate.alwaysTrue())
    expect(buildScopeFromPolicies([], "deny")).toEqual(Predicate.alwaysFalse())
  })

  it("attributes the structural scope and default deny to no policy", async () => {
    const verified = await bundle([policy("allow-all")])
    const explanation = allowedOf(explainAuthorizationPlan({ bundle: verified, action: "read", structuralScope: STRUCTURAL }))
    expect(explanation.restrictions[0]).toEqual({ kind: "structural-scope", policyIds: [], predicate: STRUCTURAL })
    expect(explanation.restrictions).toContainEqual({ kind: "default-deny", policyIds: [] })
    expect(explanation.predicate).toEqual(Predicate.and(STRUCTURAL, createAbacAuthorizer(verified).assertCollectionAction("read").scope))
  })

  it("attributes each omitted or masked field to the policy at the deciding priority", async () => {
    const verified = await bundle([
      policy("narrow", { priority: 20, read: { status: "allow", ownerId: "allow", ssn: "mask" } }),
      policy("wide", { priority: 10, read: { salary: "mask", ssn: "allow" } }),
    ])
    const explanation = allowedOf(explainAuthorizationPlan({ bundle: verified, action: "read" }))
    const field = (name: string) => explanation.restrictions.find(r => r.kind === "field" && r.field === name)
    // Salary is masked by "wide" at 10, but "narrow"'s allowlist omits every unnamed field at 20, so salary is not named
    // in the plan and is covered by the default "*" entry, which "narrow" alone produces.
    expect(field("salary")).toBeUndefined()
    // The narrow allowlist masks ssn at 20, shadowing wide's allow.
    expect(field("ssn")).toEqual({ kind: "field", field: "ssn", mode: "mask", priority: 20, policyIds: ["narrow"] })
    expect(field("*")).toEqual({ kind: "field", field: "*", mode: "omit", priority: 20, policyIds: ["narrow"] })
    expect(field("status")).toBeUndefined()
    expect(explanation.restrictions.flatMap(r => r.policyIds)).not.toContain("wide")
  })

  it("reports a row-conditional field read policy without guessing a plan", async () => {
    const verified = await bundle([policy("allow-all"), policy("locked-ssn", { effect: "deny", priority: 20, when: LOCKED, read: { ssn: "omit" } })])
    const explanation = allowedOf(explainAuthorizationPlan({ bundle: verified, action: "read" }))
    expect(explanation.allowedFields).toEqual({ kind: "row-dependent", policyIds: ["locked-ssn"] })
    expect(explanation.restrictions.some(r => r.kind === "field")).toBe(false)
    expect(explanation.predicate).toBeDefined()
  })

  it("lists inactive policies and never attributes a restriction to them", async () => {
    const verified = await bundle([policy("open-rows", { when: OPEN })], { inactivePolicyIds: ["retired"] })
    const explanation = explainAuthorizationPlan({ bundle: verified, action: "read" })
    expect(explanation.inactivePolicyIds).toEqual(["retired"])
    expect(allowedOf(explanation).restrictions.flatMap(r => r.policyIds)).not.toContain("retired")
    expect(explainAuthorizationPlan({ bundle: await bundle([policy("deny", { effect: "deny" })], { inactivePolicyIds: ["retired"] }), action: "read" }).inactivePolicyIds).toEqual(["retired"])
  })
})

describe("explainAuthorizationPlan refusal parity", () => {
  it("refuses with the reason code enforcement throws, and returns no plan", async () => {
    // A deny-only bundle has a statically false scope, which enforcement reports before the missing-allow check.
    const denyOnly = await bundle([policy("deny", { effect: "deny" })])
    const explanation = explainAuthorizationPlan({ bundle: denyOnly, action: "read", structuralScope: STRUCTURAL })
    expect(explanation).toEqual({ allowed: false, moduleKey: MODULE, action: "read", refusal: "STATICALLY_DENIED", inactivePolicyIds: [] })
    let thrown: unknown
    try {
      createAbacAuthorizer(denyOnly).assertCollectionAction("read")
    } catch (error) {
      thrown = error
    }
    expect(thrown).toBeInstanceOf(ForbiddenError)
    expect((thrown as ForbiddenError).details).toMatchObject({ reasonCode: "STATICALLY_DENIED" })
  })

  it("refuses a bundle with no policy for the action as NO_ALLOW_POLICY or a static refusal, matching enforcement", async () => {
    const other = await bundle([policy("other-action", { when: OPEN })].map(p => ({ ...p, payload: { ...p.payload, actions: ["update"] } })))
    const explanation = explainAuthorizationPlan({ bundle: other, action: "read" })
    expect(explanation.allowed).toBe(false)
    expect(() => createAbacAuthorizer(other).assertCollectionAction("read")).toThrow(ForbiddenError)
  })

  it("refuses a statically false scope as STATICALLY_DENIED", async () => {
    const neverOnly = await bundle([policy("never", { when: Predicate.alwaysFalse() })])
    const explanation = explainAuthorizationPlan({ bundle: neverOnly, action: "read" })
    expect(explanation.allowed).toBe(false)
    expect(explanation).toMatchObject({ refusal: "STATICALLY_DENIED" })
    expect("predicate" in explanation).toBe(false)
    expect(() => createAbacAuthorizer(neverOnly).assertCollectionAction("read")).toThrow(ForbiddenError)
  })
})

describe("explainAuthorizationPlan verification", () => {
  it.each([
    ["a plain object", (verified: AbacPolicyBundle) => ({ ...verified })],
    ["a JSON round trip", (verified: AbacPolicyBundle) => JSON.parse(JSON.stringify(verified)) as AbacPolicyBundle],
    ["an Object.create copy", (verified: AbacPolicyBundle) => Object.create(verified) as AbacPolicyBundle],
    ["a literal with the same fields", (verified: AbacPolicyBundle) => ({ ...verified, securityDigest: verified.securityDigest, policies: [] }) as AbacPolicyBundle],
  ])("rejects %s", async (_label, forge) => {
    const verified = await bundle([policy("allow-all")])
    expect(() => explainAuthorizationPlan({ bundle: forge(verified), action: "read" })).toThrow("ABAC bundle is not a verified production bundle")
  })
})

describe("explainAuthorizationPlan results", () => {
  it("returns deeply frozen results", async () => {
    const verified = await bundle(CASES["field read allowlists at two priorities"]!.policies)
    const explanation = allowedOf(explainAuthorizationPlan({ bundle: verified, action: "read", structuralScope: STRUCTURAL }))
    expect(Object.isFrozen(explanation)).toBe(true)
    expect(Object.isFrozen(explanation.restrictions)).toBe(true)
    expect(Object.isFrozen(explanation.restrictions[0])).toBe(true)
    expect(Object.isFrozen(explanation.predicate)).toBe(true)
    expect(Object.isFrozen((explanation.predicate as { filters: unknown[] }).filters)).toBe(true)
    expect(Object.isFrozen(explanation.inactivePolicyIds)).toBe(true)
    expect(() => (explanation.restrictions as unknown[]).push({})).toThrow(TypeError)
  })

  it("does not alias the bundle's policy condition nodes", async () => {
    const verified = await bundle([policy("open-rows", { when: OPEN })])
    const explanation = allowedOf(explainAuthorizationPlan({ bundle: verified, action: "read" }))
    const condition = verified.policies[0]!.compiledConditions
    const restricted = explanation.restrictions.find(r => r.kind === "scope-grant")
    expect(restricted).toBeDefined()
    expect(restricted!.kind === "scope-grant" && restricted!.predicate === condition).toBe(false)
  })
})
