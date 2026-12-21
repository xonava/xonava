import { describe, expect, it } from "vitest"
import { Predicate, evaluatePredicate } from "../../domain"
import { active, factsOf, mayMatch } from "../ruleIndex"
import type { RuleDefinition } from "../types"

const rule = (when: RuleDefinition["when"], extra: Partial<RuleDefinition> = {}): RuleDefinition => ({ key: "r", version: 1, priority: 1, when, actions: [{ type: "x" }], ...extra }) as RuleDefinition

describe("the required equalities of a rule", () => {
  it("are the top-level equality conditions of an AND tree, with a string, boolean or number literal", () => {
    expect(factsOf(rule(Predicate.eq("a", "x"))).equalities).toEqual([["a", "x"]])
    expect(factsOf(rule(Predicate.and(Predicate.eq("a", 1), Predicate.and(Predicate.eq("b", true), Predicate.eq("c", false))))).equalities).toEqual([["a", 1], ["b", true], ["c", false]])
    expect(factsOf(rule(Predicate.eq("a", 0))).equalities).toEqual([["a", 0]])
    expect(factsOf(rule(Predicate.eq("a", ""))).equalities).toEqual([["a", ""]])
  })

  it("leave out everything a rule can match without", () => {
    for (const when of [
      Predicate.eq("a", null as never), Predicate.eq("a", Number.NaN), Predicate.eq("a", ["x"] as never), Predicate.neq("a", "x"), Predicate.gt("a", 1), Predicate.in("a", ["x"]),
      Predicate.or(Predicate.eq("a", "x"), Predicate.eq("b", "y")), Predicate.not(Predicate.eq("a", "x")), Predicate.alwaysTrue(), Predicate.literal(false),
    ]) expect(factsOf(rule(when)).equalities, JSON.stringify(when)).toEqual([])
    expect(factsOf(rule(Predicate.and(Predicate.or(Predicate.eq("a", "x")), Predicate.eq("b", 2)))).equalities).toEqual([["b", 2]])
  })

  it("are computed once per rule", () => {
    const r = rule(Predicate.eq("a", "x"))
    expect(factsOf(r)).toBe(factsOf(r))
  })
})

describe("mayMatch is false only when the predicate cannot hold", () => {
  const r = rule(Predicate.and(Predicate.eq("a", "x"), Predicate.eq("n", 1)))
  const cases: Array<[string, Record<string, unknown>, boolean]> = [
    ["both equal", { a: "x", n: 1 }, true],
    ["another string", { a: "y", n: 1 }, false],
    ["another number", { a: "x", n: 2 }, false],
    ["a number for a string", { a: 1, n: 1 }, false],
    ["a string for a number", { a: "x", n: "1" }, false],
    ["a boolean for a string", { a: true, n: 1 }, false],
    ["missing", { n: 1 }, false],
    ["undefined", { a: undefined, n: 1 }, false],
    ["inherited names are not facts", Object.create({ a: "x", n: 1 }) as Record<string, unknown>, false],
    ["null", { a: null, n: 1 }, true],
    ["an array", { a: ["x"], n: 1 }, true],
    ["an object", { a: { v: "x" }, n: 1 }, true],
    ["a Date, which compares with an instant literal", { a: new Date("2024-01-01T00:00:00Z"), n: 1 }, true],
    ["a bigint, which compares with a number", { a: "x", n: 1n }, true],
    ["a function", { a: () => "x", n: 1 }, true],
    ["a symbol", { a: Symbol("x"), n: 1 }, true],
  ]
  it.each(cases)("%s", (_name, facts, expected) => {
    expect(mayMatch(r, facts)).toBe(expected)
  })

  it("never rejects what the evaluator accepts (soundness over many facts)", () => {
    const rules = [r, rule(Predicate.eq("a", "2024-01-01T00:00:00Z")), rule(Predicate.and(Predicate.eq("n", 1), Predicate.gte("n", 0))), rule(Predicate.eq("flag", true))]
    const values: unknown[] = ["x", "y", 1, 2, 0, "1", true, false, null, undefined, new Date("2024-01-01T00:00:00Z"), 1n, ["x"], Number.NaN, "2024-01-01T00:00:00Z"]
    for (const candidate of rules) for (const a of values) for (const n of values) for (const flag of values) {
      const facts = { a, n, flag }
      if (evaluatePredicate(facts as never, candidate.when)) expect(mayMatch(candidate, facts), String([a, n, flag].map(String))).toBe(true)
    }
  })
})

describe("the effective window", () => {
  const at = Date.parse("2025-06-01T00:00:00.000Z")
  const w = (extra: Partial<RuleDefinition>) => rule(Predicate.alwaysTrue(), extra)
  it("parses the bounds once and treats the start as inclusive and the end as exclusive", () => {
    expect(factsOf(w({ effectiveFrom: "2025-06-01T00:00:00.000Z" })).fromMs).toBe(at)
    expect(factsOf(w({ effectiveUntil: "2025-06-02T00:00:00.000Z" })).untilMs).toBe(at + 86_400_000)
    expect(factsOf(w({})).fromMs).toBeUndefined()
    expect(factsOf(w({})).untilMs).toBeUndefined()
    expect(active(w({}), at)).toBe(true)
    expect(active(w({ effectiveFrom: "2025-06-01T00:00:00.000Z" }), at)).toBe(true)
    expect(active(w({ effectiveFrom: "2025-06-01T00:00:00.001Z" }), at)).toBe(false)
    expect(active(w({ effectiveUntil: "2025-06-01T00:00:00.000Z" }), at)).toBe(false)
    expect(active(w({ effectiveUntil: "2025-06-01T00:00:00.001Z" }), at)).toBe(true)
    expect(active(w({ effectiveFrom: "2025-01-01T00:00:00.000Z", effectiveUntil: "2026-01-01T00:00:00.000Z" }), at)).toBe(true)
  })
})
