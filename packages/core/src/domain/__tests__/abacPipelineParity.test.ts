import { describe, expect, it, vi } from "vitest"
import { createAbacBundle, createAbacBundleCache } from "../abacBundleFactory"
import { assertAbacSecurityDigest, assertVerifiedAbacBundle, bindAbacSecurityDigest, isVerifiedAbacBundle, isVerifiedPolicyList } from "../abacBundleIntegrity"
import { freezePredicateTree } from "../freezePredicateTree"
import { buildActionScope, buildScopeFromPolicies, policiesForAction } from "../abacReadScope"
import { evaluateAbacActionForCollection, evaluateAbacRecordAction } from "../abacDecision"
import { resolveTieredDecision } from "../abacTierDecision"
import { buildTieredPolicyOutcome, type TieredExpressionOps } from "../policyTierResolver"
import { resolveFieldReadOverrides } from "../fieldAccess"
import { evaluatePredicateTruth } from "../evaluatePredicate"
import { Predicate, type PredicateNode } from "../predicate"
import type { AbacModuleCatalog } from "../abacCatalog"
import type { AbacPolicy, NormalizedAbacPolicy } from "../abacTypes"

/** Parity: every optimisation of the authorization path must give the decision the unoptimised code gave. */

// A small deterministic generator, so a failure names its seed.
function rng(seed: number): () => number {
  let state = seed
  return () => {
    state = (state * 1664525 + 1013904223) % 4294967296
    return state / 4294967296
  }
}

type Truth = true | false | null
type Expr = { op: "T" } | { op: "F" } | { op: "leaf"; id: number } | { op: "and" | "or"; args: Expr[] } | { op: "not"; arg: Expr }
const exprOps: TieredExpressionOps<Expr> = {
  alwaysTrue: () => ({ op: "T" }),
  alwaysFalse: () => ({ op: "F" }),
  and: (args) => ({ op: "and", args }),
  or: (args) => ({ op: "or", args }),
  not: (arg) => ({ op: "not", arg }),
}
function kleene(expr: Expr, leaves: Truth[]): Truth {
  switch (expr.op) {
    case "T": return true
    case "F": return false
    case "leaf": return leaves[expr.id]!
    case "not": { const v = kleene(expr.arg, leaves); return v === null ? null : !v }
    case "and": { let t: Truth = true; for (const a of expr.args) { const v = kleene(a, leaves); if (v === false) return false; if (v === null) t = null } return t }
    case "or": { let t: Truth = false; for (const a of expr.args) { const v = kleene(a, leaves); if (v === true) return true; if (v === null) t = null } return t }
  }
}
function size(expr: Expr): number {
  return 1 + (expr.op === "and" || expr.op === "or" ? expr.args.reduce((sum, a) => sum + size(a), 0) : expr.op === "not" ? size(expr.arg) : 0)
}

/** The tiered outcome exactly as it was built before it became linear: every tier embeds the whole "no higher tier matched" chain. */
function referenceOutcome<P>(args: { policies: P[]; priority(p: P): number; effect(p: P): "allow" | "deny"; match(p: P): Expr }): Expr {
  const ops = exprOps
  if (args.policies.length === 0) return ops.alwaysFalse()
  const grouped = new Map<number, P[]>()
  for (const p of args.policies) grouped.set(args.priority(p), [...(grouped.get(args.priority(p)) ?? []), p])
  const clauses: Expr[] = []
  let noHigher = ops.alwaysTrue()
  for (const priority of [...grouped.keys()].sort((a, b) => b - a)) {
    const tier = grouped.get(priority)!
    const matched = ops.or(tier.map(args.match))
    const allow = ops.or(tier.filter((p) => args.effect(p) === "allow").map(args.match))
    const deny = ops.or(tier.filter((p) => args.effect(p) !== "allow").map(args.match))
    clauses.push(ops.and([noHigher, allow, ops.not(deny)]))
    noHigher = ops.and([noHigher, ops.not(matched)])
  }
  return ops.or(clauses)
}

interface Spec { priority: number; effect: "allow" | "deny" }
function randomSpecs(next: () => number, count: number, tiers: number): Spec[] {
  return Array.from({ length: count }, () => ({ priority: Math.floor(next() * tiers), effect: next() < 0.6 ? "allow" : "deny" }))
}

describe("tiered scope: linear form against the quadratic form it replaced", () => {
  it("has the same Kleene truth table for every assignment of policy matches (TRUE, FALSE, UNKNOWN)", () => {
    const next = rng(7)
    for (let round = 0; round < 400; round++) {
      const specs = randomSpecs(next, 1 + Math.floor(next() * 6), 1 + Math.floor(next() * 4))
      const outcome = buildTieredPolicyOutcome({ policies: specs.map((s, id) => ({ ...s, id })), getPriority: (p) => p.priority, getEffect: (p) => p.effect, getMatch: (p): Expr => ({ op: "leaf", id: p.id }), ops: exprOps })
      const reference = referenceOutcome({ policies: specs.map((s, id) => ({ ...s, id })), priority: (p) => p.priority, effect: (p) => p.effect, match: (p) => ({ op: "leaf", id: p.id }) })
      // 3^n assignments, n <= 6
      const total = 3 ** specs.length
      for (let code = 0; code < total; code++) {
        const leaves = specs.map((_, i) => ([true, false, null] as const)[Math.floor(code / 3 ** i) % 3]!)
        expect(kleene(outcome, leaves), `round ${round} assignment ${code}`).toBe(kleene(reference, leaves))
      }
    }
  })

  it("grows linearly in the policy count where the old form grew with tiers x policies", () => {
    const specs = Array.from({ length: 200 }, (_, id) => ({ id, priority: id, effect: (id % 3 === 0 ? "deny" : "allow") as "allow" | "deny" }))
    const input = { policies: specs, getPriority: (p: (typeof specs)[number]) => p.priority, getEffect: (p: (typeof specs)[number]) => p.effect, getMatch: (p: (typeof specs)[number]): Expr => ({ op: "leaf", id: p.id }), ops: exprOps }
    const linear = size(buildTieredPolicyOutcome(input))
    const quadratic = size(referenceOutcome({ policies: specs, priority: (p) => p.priority, effect: (p) => p.effect, match: (p) => ({ op: "leaf", id: p.id }) }))
    expect(linear).toBeLessThan(200 * 12)
    expect(quadratic).toBeGreaterThan(linear * 20)
  })

  it("keeps the single-tier shape byte for byte", () => {
    const only = { priority: 1, effect: "allow" as const, match: Predicate.eq("a", 1) as PredicateNode }
    const scope = buildTieredPolicyOutcome<typeof only, PredicateNode>({ policies: [only], getPriority: (p) => p.priority, getEffect: (p) => p.effect, getMatch: (p) => p.match, ops: { alwaysTrue: () => Predicate.alwaysTrue(), alwaysFalse: () => Predicate.alwaysFalse(), and: (f) => Predicate.and(...f), or: (f) => (f.length === 1 ? f[0]! : Predicate.or(...f)), not: (f) => Predicate.not(f) } })
    expect(scope).toEqual(Predicate.and(Predicate.alwaysTrue(), only.match, Predicate.not(Predicate.or())))
  })

  it("evaluates identically on records, through the real predicate evaluator (3-valued)", () => {
    const next = rng(11)
    const values = [1, 2, null, undefined]
    for (let round = 0; round < 300; round++) {
      const specs = randomSpecs(next, 1 + Math.floor(next() * 5), 1 + Math.floor(next() * 3)).map((s, i) => ({ ...s, match: Predicate.eq(["a", "b", "c"][i % 3]!, 1 + Math.floor(next() * 2)) as PredicateNode }))
      const predicateOps: TieredExpressionOps<PredicateNode> = { alwaysTrue: () => Predicate.alwaysTrue(), alwaysFalse: () => Predicate.alwaysFalse(), and: (f) => Predicate.and(...f), or: (f) => Predicate.or(...f), not: (f) => Predicate.not(f) }
      const linear = buildTieredPolicyOutcome({ policies: specs, getPriority: (p) => p.priority, getEffect: (p) => p.effect, getMatch: (p) => p.match, ops: predicateOps })
      // The reference is the same truth table over the same matches; the record picks the leaves.
      for (let r = 0; r < 20; r++) {
        const record = { a: values[Math.floor(next() * 4)], b: values[Math.floor(next() * 4)], c: values[Math.floor(next() * 4)] }
        const leaves = specs.map((s) => evaluatePredicateTruth(record, s.match))
        const reference = referenceOutcome({ policies: specs.map((s, id) => ({ ...s, id })), priority: (p) => p.priority, effect: (p) => p.effect, match: (p) => ({ op: "leaf", id: p.id }) })
        expect(evaluatePredicateTruth(record, linear)).toBe(kleene(reference, leaves))
      }
    }
  })
})

describe("tier decision: one-pass grouping against the per-tier filter it replaced", () => {
  function referenceDecision<P extends Spec & { truth: boolean | null }>(policies: P[], defaultEffect: "allow" | "deny") {
    if (policies.length === 0) return { allowed: defaultEffect === "allow", reason: "NO_RELEVANT_POLICY", matched: [] as P[], deciding: [] as P[] }
    for (const priority of Array.from(new Set(policies.map((p) => p.priority))).sort((a, b) => b - a)) {
      const tier = policies.filter((p) => p.priority === priority)
      const matched = tier.filter((p) => p.truth !== false)
      if (matched.length === 0) continue
      const denies = matched.filter((p) => p.effect !== "allow")
      if (denies.length > 0) return { allowed: false, reason: "DENY_POLICY_MATCHED", priority, matched, deciding: denies }
      const allows = matched.filter((p) => p.truth === true)
      if (allows.length === 0) return { allowed: false, reason: "NO_POLICY_MATCHED", priority, matched: [], deciding: [] }
      return { allowed: true, reason: "ALLOW_POLICY_MATCHED", priority, matched: allows, deciding: allows }
    }
    return { allowed: defaultEffect === "allow", reason: "NO_POLICY_MATCHED", matched: [], deciding: [] }
  }

  it("returns the same decision, reason, tier and policies for random policy sets", () => {
    const next = rng(23)
    for (let round = 0; round < 2000; round++) {
      const policies = randomSpecs(next, Math.floor(next() * 8), 1 + Math.floor(next() * 4)).map((s) => ({ ...s, truth: ([true, false, null] as const)[Math.floor(next() * 3)]! }))
      const defaultEffect = next() < 0.5 ? "allow" : "deny"
      const actual = resolveTieredDecision({ policies, getPriority: (p) => p.priority, getEffect: (p) => p.effect, matches: (p) => p.truth, defaultEffect })
      const expected = referenceDecision(policies, defaultEffect)
      expect({ allowed: actual.allowed, reason: actual.reason, priority: actual.priority, matched: actual.matchedPolicies, deciding: actual.decidingPolicies })
        .toEqual({ allowed: expected.allowed, reason: expected.reason, priority: (expected as { priority?: number }).priority, matched: expected.matched, deciding: expected.deciding })
    }
  })

  it("treats an effect other than allow as a deny (fail closed)", () => {
    const decision = resolveTieredDecision({ policies: [{ priority: 1, effect: "weird" as "deny" }], getPriority: (p) => p.priority, getEffect: (p) => p.effect, matches: () => true, defaultEffect: "allow" })
    expect(decision).toMatchObject({ allowed: false, reason: "DENY_POLICY_MATCHED" })
  })
})

const catalog: AbacModuleCatalog = {
  moduleKey: "tenant.patients",
  actions: ["read", "update"],
  capabilities: [],
  fields: { status: { key: "status", type: "string", operators: ["equals"] }, ward: { key: "ward", type: "string", operators: ["equals"] } },
}
const context = { userId: "user-1", roleId: "role-1", branchId: "branch-1", tenantId: "tenant-1" }

function policy(policyId: string, effect: "allow" | "deny", priority: number, field: string, value: string, extra: Partial<AbacPolicy["payload"]> = {}): AbacPolicy {
  return {
    source: { policyId, scopeType: "role", scopeRefId: "role-1" },
    moduleKey: "tenant.patients",
    effect,
    priority,
    payload: {
      actions: ["read"],
      capabilities: [],
      conditions: { version: 2, systemScope: { logic: "AND", conditions: [{ field, operator: "equals", value }] }, userFilters: { logic: "AND", conditions: [] } },
      ...extra,
    },
  }
}

function policySet(next: () => number): AbacPolicy[] {
  return Array.from({ length: 2 + Math.floor(next() * 6) }, (_, i) => policy(`p${i}`, next() < 0.65 ? "allow" : "deny", Math.floor(next() * 4), next() < 0.5 ? "status" : "ward", next() < 0.5 ? "open" : "closed"))
}

async function bundleOf(policies: AbacPolicy[]) {
  return createAbacBundle({ provider: { resolve: async () => policies }, mode: "tenant", moduleKey: "tenant.patients", context, catalog })
}

describe("per-bundle memoisation does not change a decision", () => {
  it("gives the same scope, collection decision and record decisions on a repeat call as on a bundle's first call, over many policy sets and records", async () => {
    const next = rng(5)
    const statuses = ["open", "closed", null, undefined]
    for (let round = 0; round < 60; round++) {
      const policies = policySet(next)
      const warm = await bundleOf(policies)
      const cold = async () => bundleOf(policies)
      for (const action of ["read", "update"]) {
        const first = buildActionScope({ bundle: warm, action }).filter
        const firstDecision = evaluateAbacActionForCollection({ bundle: warm, action })
        for (let repeat = 0; repeat < 2; repeat++) {
          expect(buildActionScope({ bundle: warm, action }).filter).toEqual(first)
          expect(evaluateAbacActionForCollection({ bundle: warm, action })).toEqual(firstDecision)
        }
        const other = await cold()
        expect(buildActionScope({ bundle: other, action }).filter).toEqual(first)
        // Independent of the cache: the scope is the tiered scope of exactly the action's policies.
        expect(first).toEqual(buildScopeFromPolicies(warm.policies.filter((p) => p.payload.actions.includes(action)), "deny"))
        expect(evaluateAbacActionForCollection({ bundle: other, action })).toEqual(firstDecision)
      }
      for (let r = 0; r < 12; r++) {
        const record = { status: statuses[Math.floor(next() * 4)], ward: statuses[Math.floor(next() * 4)] }
        const expected = evaluateAbacRecordAction({ bundle: await cold(), action: "read", record })
        expect(evaluateAbacRecordAction({ bundle: warm, action: "read", record })).toEqual(expected)
        expect(evaluateAbacRecordAction({ bundle: warm, action: "read", record })).toEqual(expected)
        // The record decision agrees with the scope the same bundle compiles for a query.
        expect(expected.allowed).toBe(evaluatePredicateTruth(record, buildActionScope({ bundle: warm, action: "read" }).filter) === true)
      }
    }
  // Many generated cases: a second alone, longer when every package tests at once.
  }, 60_000)

  it("computes a verified bundle's action policies and scope once, and never shares them across bundles or actions", async () => {
    const make = () => createAbacBundle({ provider: { resolve: async () => [policy("p1", "allow", 1, "status", "open")] }, mode: "tenant", moduleKey: "tenant.patients", context, catalog })
    const a = await make()
    const b = await make()
    expect(policiesForAction(a, "read")).toBe(policiesForAction(a, "read"))
    expect(policiesForAction(a, "read")).not.toBe(policiesForAction(b, "read"))
    expect(policiesForAction(a, "update")).toEqual([])
    expect(Object.isFrozen(buildActionScope({ bundle: a, action: "read" }).filter)).toBe(true)
    expect(buildActionScope({ bundle: a, action: "read" }).filter).toBe(buildActionScope({ bundle: a, action: "read" }).filter)
    expect(buildActionScope({ bundle: a, action: "update" }).filter).toEqual(Predicate.alwaysFalse())
  })

  it("refuses a forged, spread or JSON round-tripped bundle exactly as before, whatever was cached", async () => {
    const bundle = await createAbacBundle({ provider: { resolve: async () => [policy("p1", "allow", 1, "status", "open")] }, mode: "tenant", moduleKey: "tenant.patients", context, catalog })
    buildActionScope({ bundle, action: "read" })
    await assertAbacSecurityDigest(bundle)
    for (const forged of [{ ...bundle }, JSON.parse(JSON.stringify(bundle)) as typeof bundle, structuredClone(bundle), Object.create(bundle) as typeof bundle]) {
      expect(() => buildActionScope({ bundle: forged, action: "read" })).toThrow("not a verified production bundle")
      expect(() => assertVerifiedAbacBundle(forged)).toThrow()
      await expect(assertAbacSecurityDigest(forged)).rejects.toThrow("not a verified production bundle")
    }
    // A bundle whose digest is self-consistent but never verified is still refused.
    const { securityDigest: _digest, ...rest } = bundle
    const rebound = await bindAbacSecurityDigest({ ...rest, policies: [] })
    await assertAbacSecurityDigest(rebound)
    expect(() => buildActionScope({ bundle: { ...rebound }, action: "read" })).toThrow("not a verified production bundle")
  })

  it("memoises the digest check only for the verified bundle it passed", async () => {
    const bundle = await createAbacBundle({ provider: { resolve: async () => [policy("p1", "allow", 1, "status", "open")] }, mode: "tenant", moduleKey: "tenant.patients", context, catalog })
    await assertAbacSecurityDigest(bundle)
    await assertAbacSecurityDigest(bundle)
    // The bundle is deep-frozen, so nothing can change it after the first check.
    expect(() => { (bundle.policies as NormalizedAbacPolicy[]).push(bundle.policies[0]!) }).toThrow()
    expect(() => { (bundle.policies[0] as { effect: string }).effect = "deny" }).toThrow()
  })
})

describe("field-read overrides: per-bundle ordered policies against per-row selection", () => {
  it("resolves the same overrides for every row, with and without the cache", async () => {
    const next = rng(31)
    const modes = ["allow", "omit", "mask"] as const
    for (let round = 0; round < 50; round++) {
      const policies = Array.from({ length: 1 + Math.floor(next() * 5) }, (_, i) => policy(`f${i}`, next() < 0.6 ? "allow" : "deny", Math.floor(next() * 3), next() < 0.5 ? "status" : "ward", next() < 0.5 ? "open" : "closed", {
        fieldAccess: { read: { name: modes[Math.floor(next() * 3)]!, ssn: modes[Math.floor(next() * 3)]! } },
      }))
      const bundle = await createAbacBundle({ provider: { resolve: async () => policies }, mode: "tenant", moduleKey: "tenant.patients", context, catalog: { ...catalog, fields: { ...catalog.fields, name: { key: "name", type: "string", operators: ["equals"] }, ssn: { key: "ssn", type: "string", operators: ["equals"] } } } })
      const copy = [...bundle.policies]
      for (let r = 0; r < 10; r++) {
        const record = { name: "n", ssn: "s", status: ["open", "closed", null][Math.floor(next() * 3)], ward: ["open", "closed", null][Math.floor(next() * 3)] }
        const cached = resolveFieldReadOverrides({ policies: bundle.policies as NormalizedAbacPolicy[], moduleKey: bundle.moduleKey, record })
        expect(resolveFieldReadOverrides({ policies: copy, moduleKey: bundle.moduleKey, record })).toEqual(cached)
        expect(Object.keys(cached).sort()).toEqual(Object.keys(resolveFieldReadOverrides({ policies: copy, moduleKey: bundle.moduleKey, record })).sort())
      }
    }
  })

  it("never serves a stale selection for a list that is not a verified bundle's", () => {
    const base = [{ moduleKey: "m", priority: 1, effect: "allow", compiledConditions: Predicate.alwaysTrue(), payload: { actions: ["read"], fieldAccess: { read: { a: "omit" } } } }] as unknown as NormalizedAbacPolicy[]
    expect(resolveFieldReadOverrides({ policies: base, moduleKey: "m", record: { a: 1 } }).a).toBe("omit")
    base.push({ ...base[0]!, priority: 2, effect: "deny", payload: { actions: ["read"], fieldAccess: { read: { a: "mask" } } } } as unknown as NormalizedAbacPolicy)
    expect(resolveFieldReadOverrides({ policies: base, moduleKey: "m", record: { a: 1 } }).a).toBe("omit")
    base.length = 0
    expect(resolveFieldReadOverrides({ policies: base, moduleKey: "m", record: { a: 1 } })).toEqual({})
  })
})

describe("createAbacBundleCache", () => {
  const provider = (policies: () => AbacPolicy[]) => ({ resolve: vi.fn(async () => policies()) })
  const base = (p: ReturnType<typeof provider>, overrides: Record<string, unknown> = {}) => ({ provider: p, mode: "tenant" as const, moduleKey: "tenant.patients", context, catalog, ...overrides })

  it("returns the same verified bundle object and digest for the same content, and asks the provider every time", async () => {
    const cache = createAbacBundleCache()
    const p = provider(() => [policy("p1", "allow", 1, "status", "open")])
    const first = await cache.create(base(p))
    const second = await cache.create(base(p))
    expect(second).toBe(first)
    expect(p.resolve).toHaveBeenCalledTimes(2)
    assertVerifiedAbacBundle(first)
    expect(first.securityDigest).toBe((await createAbacBundle(base(p))).securityDigest)
    expect(first).toEqual(await createAbacBundle(base(p)))
  })

  it("builds a different bundle for a changed policy, context, time, mode or catalog, and serves each back", async () => {
    const cache = createAbacBundleCache()
    let value = "open"
    const p = provider(() => [policy("p1", "allow", 1, "status", value)])
    const a = await cache.create(base(p))
    value = "closed"
    const b = await cache.create(base(p))
    expect(b).not.toBe(a)
    expect(b.securityDigest).not.toBe(a.securityDigest)
    value = "open"
    expect(await cache.create(base(p))).toBe(a)
    const otherContext = await cache.create(base(p, { context: { ...context, userId: "user-2" } }))
    expect(otherContext).not.toBe(a)
    expect(otherContext.context.userId).toBe("user-2")
    const otherCatalog = await cache.create(base(p, { catalog: { ...catalog, fields: { ...catalog.fields, extra: { key: "extra", type: "string", operators: ["equals"] } } } }))
    expect(otherCatalog).not.toBe(a)
    expect(Object.keys(otherCatalog.fieldCatalog)).toContain("extra")
    const later = await cache.create(base(p, { at: new Date("2030-01-01T00:00:00Z") }))
    expect(later).not.toBe(a)
    expect(cache.size).toBe(5)
  })

  it("without a fixed time, stops serving a policy whose window closed and serves one whose window opened", async () => {
    vi.useFakeTimers({ now: new Date("2026-06-01T12:00:00Z"), toFake: ["Date"] })
    try {
      const cache = createAbacBundleCache()
      const ends = policy("ends", "allow", 1, "status", "open")
      const starts = policy("starts", "allow", 1, "status", "closed")
      const p = provider(() => [
        { ...ends, source: { ...ends.source, endsAt: "2026-06-01T13:00:00Z" } },
        { ...starts, source: { ...starts.source, startsAt: "2026-06-01T13:00:01Z" } },
      ])
      const before = await cache.create(base(p))
      expect(before.policies.map((entry) => entry.source.policyId)).toEqual(["ends"])
      vi.setSystemTime(new Date("2026-06-01T13:00:00Z"))
      expect(await cache.create(base(p))).toBe(before)
      vi.setSystemTime(new Date("2026-06-01T13:00:01Z"))
      expect((await cache.create(base(p))).policies.map((entry) => entry.source.policyId)).toEqual(["starts"])
    } finally {
      vi.useRealTimers()
    }
  })

  it("matches the uncached result on random policy sets, including the decisions drawn from it", async () => {
    const next = rng(99)
    const cache = createAbacBundleCache({ maxEntries: 4 })
    for (let round = 0; round < 40; round++) {
      const policies = policySet(next)
      const p = provider(() => policies)
      const cached = await cache.create(base(p))
      const fresh = await createAbacBundle(base(p))
      expect(cached.securityDigest).toBe(fresh.securityDigest)
      expect(buildActionScope({ bundle: cached, action: "read" }).filter).toEqual(buildActionScope({ bundle: fresh, action: "read" }).filter)
      const record = { status: "open", ward: "closed" }
      expect(evaluateAbacRecordAction({ bundle: cached, action: "read", record })).toEqual(evaluateAbacRecordAction({ bundle: fresh, action: "read", record }))
    }
    expect(cache.size).toBeLessThanOrEqual(4)
  })

  it("does not cache a failure, and raises the error the uncached factory raises", async () => {
    const cache = createAbacBundleCache()
    const broken = provider(() => [{ ...policy("bad", "allow", 1, "missing", "x") }])
    const direct = await createAbacBundle(base(broken)).catch((error: unknown) => error as Error)
    expect(direct).toBeInstanceOf(Error)
    const viaCache = await cache.create(base(broken)).catch((error: unknown) => error as Error)
    expect(viaCache).toBeInstanceOf(Error)
    expect((viaCache as Error).message).toBe((direct as Error).message)
    expect(cache.size).toBe(0)
    await expect(cache.create(base(provider(() => []), { catalog: { ...catalog, moduleKey: "other" } }))).rejects.toThrow("Catalog moduleKey does not match")
    const failing = { resolve: vi.fn(async () => { throw new Error("provider down") }) }
    await expect(cache.create(base(failing))).rejects.toThrow("provider down")
  })

  it("evicts the least recently used bundle and rejects a bad size", async () => {
    const cache = createAbacBundleCache({ maxEntries: 2 })
    const make = (value: string) => cache.create(base(provider(() => [policy("p", "allow", 1, "status", value)])))
    const a = await make("a")
    await make("b")
    expect(await make("a")).toBe(a)
    await make("c")
    expect(cache.size).toBe(2)
    expect(await make("a")).toBe(a)
    expect(await make("b")).not.toBeUndefined()
    cache.clear()
    expect(cache.size).toBe(0)
    for (const bad of [0, -1, 1.5, Number.NaN]) expect(() => createAbacBundleCache({ maxEntries: bad })).toThrow("maxEntries")
  })

  it("builds uncached, with the factory's own error, when the input cannot be keyed", async () => {
    const cache = createAbacBundleCache()
    const p = provider(() => [])
    await expect(cache.create(base(p, { context: { ...context, fn: () => 1 } }))).rejects.toThrow()
    expect(cache.size).toBe(0)
  })

  it("is not poisoned by the caller changing its input after the call", async () => {
    const cache = createAbacBundleCache()
    const mutableContext = { ...context }
    const p = provider(() => [policy("p1", "allow", 1, "status", "open")])
    const first = await cache.create(base(p, { context: mutableContext }))
    mutableContext.userId = "user-2"
    const second = await cache.create(base(p, { context: mutableContext }))
    expect(second).not.toBe(first)
    expect(first.context.userId).toBe("user-1")
    expect(second.context.userId).toBe("user-2")
  })
})

describe("shapes and guards the truth tables cannot see", () => {
  const leaf = (id: number): Expr => ({ op: "leaf", id })
  const run = (specs: Array<{ priority: number; effect: "allow" | "deny" }>) =>
    buildTieredPolicyOutcome({ policies: specs.map((s, id) => ({ ...s, id })), getPriority: (p) => p.priority, getEffect: (p) => p.effect, getMatch: (p) => leaf(p.id), ops: exprOps })

  it("is FALSE for no policies", () => {
    expect(run([])).toEqual({ op: "F" })
  })

  it("nests two tiers as top = (T AND A AND NOT D) OR (NOT M AND lower), the lower tier without the TRUE", () => {
    const outcome = run([{ priority: 5, effect: "allow" }, { priority: 1, effect: "deny" }])
    expect(outcome).toEqual({
      op: "or",
      args: [
        { op: "and", args: [{ op: "T" }, { op: "or", args: [leaf(0)] }, { op: "not", arg: { op: "or", args: [] } }] },
        { op: "and", args: [{ op: "not", arg: { op: "or", args: [leaf(0)] } }, { op: "and", args: [{ op: "or", args: [] }, { op: "not", arg: { op: "or", args: [leaf(1)] } }] }] },
      ],
    })
  })

  it("treats any effect but allow as a deny in the scope too", () => {
    const outcome = run([{ priority: 1, effect: "weird" as "deny" }])
    for (const leaves of [[true], [false], [null]] as Truth[][]) expect(kleene(outcome, leaves)).toBe(false)
  })
})

describe("verification helpers", () => {
  it("name only verified bundles and their policy lists", async () => {
    const bundle = await bundleOf([policy("p1", "allow", 1, "status", "open")])
    expect(isVerifiedAbacBundle(bundle)).toBe(true)
    expect(isVerifiedPolicyList(bundle.policies)).toBe(true)
    for (const other of [{ ...bundle }, structuredClone(bundle), null, undefined, "bundle", 1, {}]) expect(isVerifiedAbacBundle(other)).toBe(false)
    for (const other of [[...bundle.policies], structuredClone(bundle.policies), null, undefined, "list", 1, {}]) expect(isVerifiedPolicyList(other)).toBe(false)
  })

  it("recomputes the digest of a verified bundle once", async () => {
    const bundle = await bundleOf([policy("p1", "allow", 1, "status", "open")])
    const digest = vi.spyOn(crypto.subtle, "digest")
    try {
      await assertAbacSecurityDigest(bundle)
      await assertAbacSecurityDigest(bundle)
      await assertAbacSecurityDigest(bundle)
      expect(digest).toHaveBeenCalledTimes(1)
    } finally { digest.mockRestore() }
  })

  it("never caches the derived data of a bundle that is not verified", () => {
    const loose = { moduleKey: "tenant.patients", defaultEffect: "deny", policies: [{ moduleKey: "tenant.patients", payload: { actions: ["read"] } }] } as unknown as Parameters<typeof policiesForAction>[0]
    expect(policiesForAction(loose, "read")).toHaveLength(1)
    ;(loose.policies as unknown[]).length = 0
    expect(policiesForAction(loose, "read")).toHaveLength(0)
    expect(policiesForAction(loose, "read")).not.toBe(policiesForAction(loose, "read"))
  })

  it("freezes a predicate tree in place, skipping subtrees that are already frozen", () => {
    const grandchild = Predicate.eq("a", 1) as PredicateNode
    const frozenChild = Object.freeze(Predicate.not(grandchild)) as PredicateNode
    const open = Predicate.or(Predicate.eq("b", 2), Predicate.and(Predicate.eq("c", 3)), frozenChild)
    expect(freezePredicateTree(open)).toBe(open)
    expect(Object.isFrozen(open)).toBe(true)
    expect(Object.isFrozen((open as { filters: unknown[] }).filters)).toBe(true)
    for (const child of (open as { filters: PredicateNode[] }).filters) expect(Object.isFrozen(child)).toBe(true)
    const nested = (open as { filters: PredicateNode[] }).filters[1] as { filters: unknown[] }
    expect(Object.isFrozen(nested.filters)).toBe(true)
    expect(Object.isFrozen((nested.filters[0]))).toBe(true)
    // A frozen node is a boundary: what it holds was frozen (or not) by its owner.
    expect(Object.isFrozen(grandchild)).toBe(false)
    const not = Predicate.not(Predicate.eq("d", 4)) as { filter: object }
    freezePredicateTree(not as never)
    expect(Object.isFrozen(not.filter)).toBe(true)
  })

  it("returns one simplified scope per verified bundle and action", async () => {
    const two = () => [policy("p1", "allow", 1, "status", "open"), policy("p2", "allow", 1, "ward", "closed")]
    const a = await bundleOf(two())
    const b = await bundleOf(two())
    const first = evaluateAbacActionForCollection({ bundle: a, action: "read" }).scope
    expect(evaluateAbacActionForCollection({ bundle: a, action: "read" }).scope).toBe(first)
    expect(evaluateAbacActionForCollection({ bundle: b, action: "read" }).scope).not.toBe(first)
    expect(evaluateAbacActionForCollection({ bundle: a, action: "update" }).scope).not.toBe(first)
    expect(Object.isFrozen(first)).toBe(true)
  })
})

describe("createAbacBundleCache edges", () => {
  it("accepts a single entry and keeps only it", async () => {
    const cache = createAbacBundleCache({ maxEntries: 1 })
    const make = (value: string) => cache.create({ provider: { resolve: async () => [policy("p", "allow", 1, "status", value)] }, mode: "tenant", moduleKey: "tenant.patients", context, catalog })
    const a = await make("a")
    expect(await make("a")).toBe(a)
    await make("b")
    expect(cache.size).toBe(1)
    expect(await make("a")).not.toBe(a)
  })

  it("builds, and does not keep, a bundle whose input cannot be keyed but can be built", async () => {
    const cache = createAbacBundleCache()
    const input = { provider: { resolve: async () => [policy("p", "allow", 1, "status", "open")] }, mode: "tenant" as const, moduleKey: "tenant.patients", context, catalog: { ...catalog, note: () => 1 } as never }
    const a = await cache.create(input)
    const b = await cache.create(input)
    expect(a).not.toBe(b)
    expect(a.securityDigest).toBe(b.securityDigest)
    expect(cache.size).toBe(0)
    assertVerifiedAbacBundle(a)
  })

  it("defaults to 64 entries", async () => {
    const cache = createAbacBundleCache()
    for (let i = 0; i < 70; i++) await cache.create({ provider: { resolve: async () => [policy("p", "allow", 1, "status", `v${i}`)] }, mode: "tenant", moduleKey: "tenant.patients", context, catalog })
    expect(cache.size).toBe(64)
  })
})
