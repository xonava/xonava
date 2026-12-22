/** When a predicate is compiled, which objects may be, and what the policy index may leave out. */
import { describe, expect, it } from "vitest"
import { bindAbacSecurityDigest } from "../abacBundleIntegrity"
import { evaluateAbacActionForCollection, evaluateAbacRecordAction, evaluateAbacRecordCapability } from "../abacDecision"
import { COMPILE_AFTER_EVALUATIONS, compilePredicate, isCompilable, predicateTruth, registerCompilable, registerCompiledScope } from "../compiledPredicate"
import { compiledScopes } from "../compiledScopes"
import { evaluatePredicate, MAX_PREDICATE_EVALUATION_DEPTH } from "../evaluatePredicate"
import { candidatePolicies, leadingEquality, markIndexable, MIN_INDEXED_POLICIES, policiesNaming } from "../policyIndex"
import { Predicate, type PredicateNode } from "../predicate"
import type { NormalizedAbacPolicy } from "../abacTypes"

const conditions = { version: 2 as const, systemScope: { logic: "AND" as const, conditions: [] }, userFilters: { logic: "AND" as const, conditions: [] } }

const policy = (id: string, when: PredicateNode, over: Partial<NormalizedAbacPolicy> = {}): NormalizedAbacPolicy => ({
  source: { policyId: id, scopeType: "tenant_default" }, moduleKey: "m", effect: "allow", priority: 1,
  payload: { actions: ["read"], capabilities: ["export"], conditions }, compiledConditions: when, ...over,
})

const bind = (policies: NormalizedAbacPolicy[]) =>
  bindAbacSecurityDigest({ mode: "tenant", moduleKey: "m", context: {}, defaultEffect: "deny", fieldCatalog: {}, policies })

const regions = (count: number) => Array.from({ length: count }, (_, i) => policy(`p${i}`, Predicate.eq("region", `r${i}`)))

describe("compiling", () => {
  it("interprets a predicate until it has been evaluated often enough, then keeps its closure", () => {
    const holder = {}
    registerCompilable([holder])
    const is = (value: number) => Predicate.eq("a", value)
    for (let evaluation = 1; evaluation < COMPILE_AFTER_EVALUATIONS; evaluation++) expect(predicateTruth(holder, { a: 1 }, is(2))).toBe(false)
    // This evaluation compiles the predicate it is given; later ones answer from that closure.
    expect(predicateTruth(holder, { a: 1 }, is(1))).toBe(true)
    expect(predicateTruth(holder, { a: 1 }, is(2))).toBe(true)
  })

  it("keeps interpreting what it cannot compile", () => {
    const holder = {}
    registerCompilable([holder])
    const unknown = { kind: "xor" } as never
    for (let evaluation = 0; evaluation < COMPILE_AFTER_EVALUATIONS * 2; evaluation++) expect(predicateTruth(holder, {}, unknown)).toBeNull()
  })

  it("never compiles an unregistered holder", () => {
    const holder = {}
    for (let evaluation = 0; evaluation < COMPILE_AFTER_EVALUATIONS * 2; evaluation++) expect(predicateTruth(holder, { a: 1 }, Predicate.eq("a", 1))).toBe(true)
    expect(predicateTruth(holder, { a: 1 }, Predicate.eq("a", 2))).toBe(false)
  })

  it("refuses a tree of groups too deep, as it does one of negations", () => {
    const nested = (levels: number) => { let node: PredicateNode = Predicate.eq("a", 1); for (let i = 0; i < levels; i++) node = Predicate.and(node); return node }
    expect(compilePredicate(nested(MAX_PREDICATE_EVALUATION_DEPTH))).not.toBeNull()
    expect(compilePredicate(nested(MAX_PREDICATE_EVALUATION_DEPTH + 1))).toBeNull()
  })

  it.each([
    ["negations", (node: PredicateNode) => Predicate.not(node)],
    ["groups", (node: PredicateNode) => Predicate.or(Predicate.literal(false), node)],
  ])("offers a scope's closure only where the whole tree of %s stays inside the depth limit, and registers it once", (_name, wrap) => {
    let scope: PredicateNode = Predicate.eq("a", 1)
    for (let level = 0; level < 100; level++) scope = wrap(scope)
    registerCompiledScope(scope)
    const offered = compiledScopes.get(scope)!
    registerCompiledScope(scope)
    expect(compiledScopes.get(scope)).toBe(offered)
    for (let evaluation = 1; evaluation < COMPILE_AFTER_EVALUATIONS; evaluation++) expect(offered(0)).toBeUndefined()
    expect(offered(MAX_PREDICATE_EVALUATION_DEPTH - 100)!({ a: 1 })).toBe(true)
    expect(offered(MAX_PREDICATE_EVALUATION_DEPTH - 99)).toBeUndefined()
  })

  it("builds no code from strings", () => {
    const original = globalThis.Function
    globalThis.Function = (() => { throw new Error("code from a string") }) as never
    try {
      expect(compilePredicate(Predicate.and(Predicate.eq("a", "x"), Predicate.in("a", ["x"])))!({ a: "x" })).toBe(true)
    } finally {
      globalThis.Function = original
    }
  })
})

describe("only a verified bundle's own objects are compiled or indexed", () => {
  it("accepts the bundle's policies and refuses every copy of them", async () => {
    const bundle = await bind(regions(20))
    const verified = bundle.policies[0]!
    expect(isCompilable(verified)).toBe(true)
    expect(isCompilable({ ...verified })).toBe(false)
    expect(isCompilable(structuredClone(verified))).toBe(false)
    expect(isCompilable(JSON.parse(JSON.stringify(verified)) as object)).toBe(false)
    expect(isCompilable(verified as unknown as Readonly<NormalizedAbacPolicy>)).toBe(true)
    expect(() => { (verified.compiledConditions as { value?: unknown }).value = "other" }).toThrow(TypeError)
    expect(() => { verified.effect = "deny" }).toThrow(TypeError)
  })

  it("shares nothing between two bundles of the same input", async () => {
    const input = regions(3)
    const [left, right] = [await bind(input), await bind(input)]
    expect(left.policies[0]).not.toBe(right.policies[0])
    expect(left.policies[0]!.compiledConditions).not.toBe(right.policies[0]!.compiledConditions)
    expect(isCompilable(input[0]!)).toBe(false)
  })

  it("scans a forged bundle: a spread copy, a JSON round trip and a cast decide from their own content", async () => {
    const bundle = await bind(regions(20))
    for (let row = 0; row < 20; row++) evaluateAbacRecordAction({ bundle, action: "read", record: { region: "r3" } })
    const changed = (policies: NormalizedAbacPolicy[]) => ({ ...bundle, policies })
    const denying = bundle.policies.map((p) => ({ ...p, effect: "deny" as const }))
    const roundTripped = JSON.parse(JSON.stringify(changed(denying))) as typeof bundle
    for (const forged of [changed(denying), roundTripped, changed(denying) as typeof bundle]) {
      expect(evaluateAbacRecordAction({ bundle: forged, action: "read", record: { region: "r3" } }).allowed).toBe(false)
    }
    // A mutable list is never indexed, so editing it after a decision is seen at once.
    const mutable = changed([...bundle.policies])
    expect(evaluateAbacRecordAction({ bundle: mutable, action: "read", record: { region: "r3" } }).allowed).toBe(true)
    mutable.policies[3] = { ...mutable.policies[3]!, compiledConditions: Predicate.eq("region", "elsewhere") }
    expect(evaluateAbacRecordAction({ bundle: mutable, action: "read", record: { region: "r3" } }).allowed).toBe(false)
    expect(evaluateAbacRecordCapability({ bundle: mutable, capability: "export", record: { region: "r3" } }).allowed).toBe(false)
  })
})

describe("the policy index", () => {
  const list = (policies: NormalizedAbacPolicy[]) => {
    markIndexable(policies)
    return policies
  }
  const ids = (policies: readonly NormalizedAbacPolicy[]) => policies.map((p) => p.source.policyId)

  it("takes only the equality the interpreter reaches first", () => {
    const eq = Predicate.eq("a", "x")
    expect(leadingEquality(eq)).toStrictEqual({ field: "a", value: "x" })
    expect(leadingEquality(Predicate.and(Predicate.and(eq, Predicate.eq("b", 1)), Predicate.eq("c", 2)))).toStrictEqual({ field: "a", value: "x" })
    expect(leadingEquality(Predicate.and(Predicate.gt("b", 1), eq))).toBeUndefined()
    expect(leadingEquality(Predicate.or(eq, eq))).toBeUndefined()
    expect(leadingEquality(Predicate.not(eq))).toBeUndefined()
    expect(leadingEquality(Predicate.and())).toBeUndefined()
    expect(leadingEquality(Predicate.neq("a", "x"))).toBeUndefined()
    expect(leadingEquality(Predicate.eq("a", null))).toBeUndefined()
    expect(leadingEquality(Predicate.eq("a", Number.NaN))).toBeUndefined()
  })

  it("keeps every policy that could be TRUE or UNKNOWN, in order", () => {
    const policies = list([
      ...regions(MIN_INDEXED_POLICIES),
      policy("number", Predicate.eq("region", 5)),
      policy("open", Predicate.gt("amount", 1)),
    ])
    expect(ids(candidatePolicies(policies, { region: "r2" }))).toStrictEqual(["p2", "number", "open"])
    expect(ids(candidatePolicies(policies, { region: "nowhere" }))).toStrictEqual(["number", "open"])
    // Another kind is incomparable, so UNKNOWN: the string policies stay.
    expect(candidatePolicies(policies, { region: 6 })).toHaveLength(MIN_INDEXED_POLICIES + 1)
    for (const region of [null, undefined, 1n, Number.NaN, new Date(), ["r2"], {}]) expect(candidatePolicies(policies, { region })).toHaveLength(policies.length)
    for (const record of [{ region: null }, {}, { region: 1n }, Object.create({ region: "r2" }) as object]) expect(candidatePolicies(policies, record as never)).toHaveLength(policies.length)
  })

  it("denies for no matching policy, not for no relevant one, when the index leaves none", async () => {
    const bundle = await bind(regions(MIN_INDEXED_POLICIES))
    const decision = evaluateAbacRecordAction({ bundle, action: "read", record: { region: "nowhere" } })
    expect(decision).toStrictEqual({ allowed: false, target: { type: "action", key: "read" }, reasonCode: "NO_POLICY_MATCHED", evidence: [] })
    expect(decision).toStrictEqual(evaluateAbacRecordAction({ bundle: { ...bundle, policies: [...bundle.policies] }, action: "read", record: { region: "nowhere" } }))
    expect(evaluateAbacRecordAction({ bundle, action: "none", record: {} }).reasonCode).toBe("NO_RELEVANT_POLICY")
    expect(Object.isFrozen(policiesNaming(bundle.policies, "m", "actions", "read"))).toBe(true)
  })

  it("indexes a boolean equality", () => {
    const policies = list(Array.from({ length: MIN_INDEXED_POLICIES }, (_, i) => policy(`p${i}`, Predicate.eq("flag", i % 2 === 0))))
    expect(leadingEquality(Predicate.eq("flag", false))).toStrictEqual({ field: "flag", value: false })
    expect(candidatePolicies(policies, { flag: true })).toHaveLength(MIN_INDEXED_POLICIES / 2)
  })

  it("does not read a getter itself", () => {
    const policies = list(regions(MIN_INDEXED_POLICIES))
    let reads = 0
    const record = { get region() { reads++; return "r2" } }
    expect(candidatePolicies(policies, record)).toBe(policies)
    expect(reads).toBe(0)
  })

  it("leaves a short, an unmarked and an unseparable list whole", () => {
    const short = list(regions(MIN_INDEXED_POLICIES - 1))
    const unmarked = regions(MIN_INDEXED_POLICIES)
    const same = list(Array.from({ length: MIN_INDEXED_POLICIES }, (_, i) => policy(`p${i}`, Predicate.eq("region", "r1"))))
    for (const policies of [short, unmarked, same]) expect(candidatePolicies(policies, { region: "other" })).toBe(policies)
  })

  it("groups a verified list by module, action and capability, and remembers no unknown name", async () => {
    const bundle = await bind([...regions(MIN_INDEXED_POLICIES), policy("write", Predicate.alwaysTrue(), { payload: { actions: ["update", "update"], capabilities: [], conditions } })])
    expect(ids(policiesNaming(bundle.policies, "m", "actions", "update"))).toStrictEqual(["write"])
    expect(policiesNaming(bundle.policies, "m", "actions", "read")).toBe(policiesNaming(bundle.policies, "m", "actions", "read"))
    expect(policiesNaming(bundle.policies, "m", "capabilities", "export")).toHaveLength(MIN_INDEXED_POLICIES)
    expect(policiesNaming(bundle.policies, "other", "actions", "read")).toStrictEqual([])
    expect(policiesNaming(bundle.policies, "m", "actions", "nope")).toBe(policiesNaming(bundle.policies, "m", "actions", "also-nope"))
  })
})

describe("a compiled action scope", () => {
  const rows = (required: PredicateNode) => Array.from({ length: 20 }, (_, i) => evaluatePredicate({ tenantId: "t", region: `r${i}` }, required))

  it("is registered only once the bundle is asked a second time", async () => {
    const bundle = await bind(regions(3))
    const scope = evaluateAbacActionForCollection({ bundle, action: "read" }).scope
    expect(compiledScopes.has(scope)).toBe(false)
    expect(evaluateAbacActionForCollection({ bundle, action: "read" }).scope).toBe(scope)
    expect(compiledScopes.has(scope)).toBe(true)
    expect(rows(Predicate.and(Predicate.eq("tenantId", "t"), scope))).toStrictEqual(Array.from({ length: 20 }, (_, i) => i < 3))
  })

  // Priorities make the scope a right-nested tree, two levels a tier: these sizes put it just inside and just past the limit.
  it.each([124, 125, 126, 127, 128, 129])("decides and refuses deep wrappers of %i tiers exactly as the interpreter does", async (tiers) => {
    const bundle = await bind(Array.from({ length: tiers }, (_, i) => policy(`p${i}`, Predicate.eq("region", `r${i}`), { priority: i })))
    evaluateAbacActionForCollection({ bundle, action: "read" })
    const scope = evaluateAbacActionForCollection({ bundle, action: "read" }).scope
    const interpreted = structuredClone(scope)
    const wrap = (node: PredicateNode, levels: number) => { let out = node; for (let i = 0; i < levels; i++) out = Predicate.and(out); return out }
    const outcome = (node: PredicateNode) => { try { return evaluatePredicate({ region: `r${tiers - 1}` }, node) } catch (error) { return (error as Error).message } }
    for (let evaluation = 0; evaluation < COMPILE_AFTER_EVALUATIONS; evaluation++) outcome(scope)
    for (let levels = 0; levels <= 8; levels++) expect(outcome(wrap(scope, levels)), `${levels}`).toBe(outcome(wrap(interpreted, levels)))
  })

  it("reaches the limit within the tested sizes", async () => {
    const heightOf = (node: PredicateNode): number => node.kind === "not" ? 1 + heightOf(node.filter)
      : node.kind === "and" || node.kind === "or" ? 1 + Math.max(-1, ...node.filters.map(heightOf)) : 0
    const heights = await Promise.all([124, 129].map(async (tiers) => {
      const bundle = await bind(Array.from({ length: tiers }, (_, i) => policy(`p${i}`, Predicate.eq("region", `r${i}`), { priority: i })))
      return heightOf(evaluateAbacActionForCollection({ bundle, action: "read" }).scope)
    }))
    expect(heights[0]).toBeLessThan(MAX_PREDICATE_EVALUATION_DEPTH)
    expect(heights[1]).toBeGreaterThan(MAX_PREDICATE_EVALUATION_DEPTH)
  })
})
