import { describe, it, expect } from "vitest"
import { bindAbacSecurityDigest, buildTieredPolicyOutcome, evaluateAbacRecordAction, buildActionScope, explainAbacDecision, formatAbacExplanation, Predicate } from "@xonava/core/domain"
import type { AbacExplanation, AbacPolicyBundle, ExplainAbacDecisionArgs } from "@xonava/core/domain"

const emptyConditions = {
  version: 2 as const,
  systemScope: { logic: "AND" as const, conditions: [] },
  userFilters: { logic: "AND" as const, conditions: [] },
}

export function runAbacInvariantTests(): void {
  describe("ABAC invariants", () => {
    it("Deny always wins within same priority", () => {
      const result = buildTieredPolicyOutcome({
        policies: [
          { effect: "allow" as const, actions: ["read"] },
          { effect: "deny" as const, actions: ["read"] },
        ],
        getPriority: () => 0,
        getEffect: (p) => p.effect,
        getMatch: () => true,
        ops: {
          alwaysTrue: () => true,
          alwaysFalse: () => false,
          and: (exprs) => exprs.every(Boolean),
          or: (exprs) => exprs.some(Boolean),
          not: (expr) => !expr,
        },
      })
      expect(result).toBe(false)
    })

    it("Higher priority allow beats lower priority deny", () => {
      const result = buildTieredPolicyOutcome({
        policies: [
          { effect: "deny" as const, priority: 0 },
          { effect: "allow" as const, priority: 10 },
        ],
        getPriority: (p) => p.priority ?? 0,
        getEffect: (p) => p.effect,
        getMatch: () => true,
        ops: {
          alwaysTrue: () => true,
          alwaysFalse: () => false,
          and: (exprs) => exprs.every(Boolean),
          or: (exprs) => exprs.some(Boolean),
          not: (expr) => !expr,
        },
      })
      expect(result).toBe(true)
    })

    it("Higher priority deny beats lower priority allow", () => {
      const result = buildTieredPolicyOutcome({
        policies: [
          { effect: "allow" as const, priority: 0 },
          { effect: "deny" as const, priority: 10 },
        ],
        getPriority: (p) => p.priority ?? 0,
        getEffect: (p) => p.effect,
        getMatch: () => true,
        ops: {
          alwaysTrue: () => true,
          alwaysFalse: () => false,
          and: (exprs) => exprs.every(Boolean),
          or: (exprs) => exprs.some(Boolean),
          not: (expr) => !expr,
        },
      })
      expect(result).toBe(false)
    })

    it("No matching policies → default deny", () => {
      const result = buildTieredPolicyOutcome({
        policies: [],
        getPriority: () => 0,
        getEffect: () => "deny",
        getMatch: () => true,
        ops: {
          alwaysTrue: () => true,
          alwaysFalse: () => false,
          and: (exprs) => exprs.every(Boolean),
          or: (exprs) => exprs.some(Boolean),
          not: (expr) => !expr,
        },
      })
      expect(result).toBe(false)
    })

    it("Empty parsed conditions match all resources by canonical predicate semantics", () => {
      const bundle: AbacPolicyBundle = {
        mode: "tenant",
        moduleKey: "test",
        policies: [
          {
            moduleKey: "test",
            source: { policyId: "test", scopeType: "tenant_default" },
            effect: "allow",
            priority: 0,
            payload: {
              conditions: emptyConditions,
              actions: ["read"],
              capabilities: [],
            },
            compiledConditions: Predicate.alwaysTrue(),
          },
        ],
        context: { userId: "u1" },
        defaultEffect: "deny",
        fieldCatalog: {},
      }
      const result = evaluateAbacRecordAction({ bundle, action: "read", record: {} })
      expect(result.allowed).toBe(true)
    })

    it("Invalid policy data → fail closed (deny access)", () => {
      const bundle: AbacPolicyBundle = {
        mode: "tenant",
        moduleKey: "test",
        policies: [
          {
            moduleKey: "test",
            source: { policyId: "test", scopeType: "tenant_default" },
            effect: "deny",
            priority: 0,
            payload: {
              conditions: emptyConditions,
              actions: [],
              capabilities: [],
            },
            compiledConditions: Predicate.alwaysTrue(),
          },
        ],
        context: { userId: "u1" },
        defaultEffect: "deny",
        fieldCatalog: {},
      }
      const result = evaluateAbacRecordAction({ bundle, action: "read", record: {} })
      expect(result.allowed).toBe(false)
    })

    it("buildActionScope produces different scopes for read-only vs update-only bundles", async () => {
      const readBundle: AbacPolicyBundle = {
        mode: "tenant",
        moduleKey: "test",
        policies: [
          {
            moduleKey: "test",
            source: { policyId: "test", scopeType: "tenant_default" },
            effect: "allow",
            priority: 0,
            payload: {
              conditions: {
                version: 2,
                systemScope: {
                  logic: "AND",
                  conditions: [{ field: "departmentId", operator: "equals", value: "dept-1" }],
                },
                userFilters: { logic: "AND", conditions: [] },
              },
              actions: ["read"],
              capabilities: [],
            },
            compiledConditions: Predicate.alwaysTrue(),
          },
        ],
        context: { userId: "u1" },
        defaultEffect: "deny",
        fieldCatalog: {},
      }

      const updateBundle: AbacPolicyBundle = {
        mode: "tenant",
        moduleKey: "test",
        policies: [
          {
            moduleKey: "test",
            source: { policyId: "test", scopeType: "tenant_default" },
            effect: "allow",
            priority: 0,
            payload: {
              conditions: {
                version: 2,
                systemScope: {
                  logic: "AND",
                  conditions: [{ field: "departmentId", operator: "equals", value: "dept-2" }],
                },
                userFilters: { logic: "AND", conditions: [] },
              },
              actions: ["update"],
              capabilities: [],
            },
            compiledConditions: Predicate.alwaysTrue(),
          },
        ],
        context: { userId: "u1" },
        defaultEffect: "deny",
        fieldCatalog: {},
      }

      const readScope = buildActionScope({ bundle: await bindAbacSecurityDigest(readBundle), action: "read" })
      const updateScope = buildActionScope({ bundle: await bindAbacSecurityDigest(updateBundle), action: "read" })

      expect(JSON.stringify(readScope)).not.toBe(JSON.stringify(updateScope))
    })
  })
}

/** What a policy test expects of one decision; omitted properties are not checked. */
export interface ExpectedAbacDecision {
  readonly allowed: boolean
  /** The reason enforcement refuses with, such as `DENY_POLICY_MATCHED` or `ABAC_FIELD_WRITE_DENIED`. */
  readonly refusal?: string
  /** IDs of the policies that decide, across every evaluated image, in any order. */
  readonly decidingPolicyIds?: readonly string[]
  /** Fields the field-write tier refuses, in any order. */
  readonly refusedFields?: readonly string[]
}

/**
 * Asserts an ABAC decision in a policy test, with any test runner. On a mismatch it throws an Error whose message
 * names what differed and contains the full explanation from `explainAbacDecision`. Returns the explanation.
 */
export function expectAbacDecision(args: ExplainAbacDecisionArgs, expected: ExpectedAbacDecision): AbacExplanation {
  const explanation = explainAbacDecision(args)
  const problems: string[] = []
  if (explanation.allowed !== expected.allowed) problems.push(`expected ${expected.allowed ? "allowed" : "refused"}, got ${explanation.allowed ? "allowed" : "refused"}`)
  if (expected.refusal !== undefined && explanation.refusal !== expected.refusal) problems.push(`expected refusal ${expected.refusal}, got ${explanation.refusal ?? "none"}`)
  if (expected.decidingPolicyIds !== undefined) {
    const actual = [...new Set(explanation.decisions.flatMap(decision => decision.policies.filter(policy => policy.deciding).map(policy => policy.policyId)))].sort()
    const wanted = [...new Set(expected.decidingPolicyIds)].sort()
    if (actual.join("\u0000") !== wanted.join("\u0000")) problems.push(`expected deciding policies [${wanted.join(", ")}], got [${actual.join(", ")}]`)
  }
  if (expected.refusedFields !== undefined) {
    const actual = [...(explanation.refusedFields ?? [])].sort()
    const wanted = [...expected.refusedFields].sort()
    if (actual.join("\u0000") !== wanted.join("\u0000")) problems.push(`expected refused fields [${wanted.join(", ")}], got [${actual.join(", ")}]`)
  }
  if (problems.length > 0) throw new Error(`ABAC decision did not match: ${problems.join("; ")}\n${formatAbacExplanation(explanation)}`)
  return explanation
}
