/**
 * The indexed (`trace: "none"`) and compiled rule evaluation against the linear, interpreted one: seeded random rule sets
 * with versions, windows, conflict keys and ties. The reference is a set compiled for one evaluation only (never compiled
 * to closures) read through the full trace, which visits every rule.
 */
import { describe, expect, it } from "vitest"
import { compileRuleSet, evaluateRuleSet } from "../ruleEngine"
import { currentCandidates } from "../ruleIndex"
import type { RuleConflictResolution, RuleDefinition, RuleSetDefinition } from "../types"
import type { PredicateNode } from "../../domain"

type Random = () => number
function seeded(seed: number): Random {
  let state = seed >>> 0
  return () => {
    state = (state + 0x6d2b79f5) >>> 0
    let t = state
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}
const pick = <T>(random: Random, list: readonly T[]): T => list[Math.floor(random() * list.length)]!

const VALUES = ["a", "b", "1", 1, 0, -0, 2, true, false, "2026-01-01T00:00:00Z"] as const
const INSTANTS = ["2025-01-01T00:00:00.000Z", "2026-01-01T00:00:00.000Z", "2027-01-01T00:00:00.000Z"] as const

function condition(random: Random): PredicateNode {
  const field = pick(random, ["x", "y", "z"])
  const op = pick(random, ["eq", "eq", "eq", "neq", "gt", "in", "isNull", "between"] as const)
  const value = op === "in" ? [pick(random, VALUES), pick(random, VALUES)] : op === "between" ? { from: pick(random, VALUES), to: pick(random, VALUES) }
    : random() < 0.1 ? (random() < 0.5 ? null : new Date("2026-01-01T00:00:00Z")) : pick(random, VALUES)
  return { kind: "condition", field, op, value: value as never }
}

function predicate(random: Random, depth = 0): PredicateNode {
  if (depth < 2 && random() < 0.5) return { kind: pick(random, ["and", "and", "or"] as const), filters: Array.from({ length: Math.floor(random() * 3) }, () => predicate(random, depth + 1)) }
  return random() < 0.1 ? { kind: "not", filter: condition(random) } : condition(random)
}

function ruleSet(random: Random): RuleSetDefinition {
  const keys = 1 + Math.floor(random() * 30)
  const rules: RuleDefinition[] = []
  const taken = new Set<string>()
  const count = Math.floor(random() * 60)
  for (let i = 0; i < count; i++) {
    const key = `k${Math.floor(random() * keys)}`
    const version = 1 + Math.floor(random() * 3)
    if (taken.has(`${key}@${version}`)) continue
    taken.add(`${key}@${version}`)
    const from = random() < 0.2 ? pick(random, INSTANTS.slice(0, 2)) : undefined
    const until = random() < 0.2 ? INSTANTS[2] : undefined
    rules.push({
      key, version, priority: Math.floor(random() * 3), when: predicate(random), actions: [{ i }],
      ...(random() < 0.3 ? { conflictKey: pick(random, ["g1", "g2"]) } : {}),
      ...(from ? { effectiveFrom: from } : {}), ...(until ? { effectiveUntil: until } : {}),
    })
  }
  const conflictResolution: RuleConflictResolution = pick(random, [
    { kind: "all-matches" }, { kind: "highest-priority", onPriorityTie: "rule-key" }, { kind: "highest-priority", onPriorityTie: "error" },
    { kind: "highest-priority-per-key", onPriorityTie: "rule-key" }, { kind: "highest-priority-per-key", onPriorityTie: "error" },
  ])
  return { key: "set", version: 1, rules, conflictResolution }
}

function facts(random: Random): Record<string, unknown> {
  const data: Record<string, unknown> = {}
  for (const field of ["x", "y", "z"]) {
    if (random() < 0.15) continue
    data[field] = random() < 0.2 ? pick(random, [null, undefined, 1n, new Date("2026-01-01T00:00:00Z"), [1], {}]) : pick(random, VALUES)
  }
  return data
}

function observe(call: () => unknown): unknown {
  try {
    return call()
  } catch (error) {
    return { error: [(error as Error).name, (error as Error).message] }
  }
}

describe("indexed, compiled rule evaluation against the linear interpreted one", () => {
  it("agrees on seeded random rule sets and facts, tie errors included", () => {
    const random = seeded(31)
    let failures = 0
    let matched = 0
    let skipped = 0
    for (let round = 0; round < 500; round++) {
      const definition = ruleSet(random)
      const set = compileRuleSet(definition)
      for (let evaluation = 0; evaluation < 30; evaluation++) {
        const data = facts(random)
        const at = new Date(Date.parse(pick(random, INSTANTS)) + pick(random, [-1, 0, 1]))
        const reference = observe(() => evaluateRuleSet(compileRuleSet(definition), data, at))
        const full = observe(() => evaluateRuleSet(set, data, at))
        const indexed = observe(() => evaluateRuleSet(set, data, at, { trace: "none" }))
        expect(full, `${round}/${evaluation}`).toStrictEqual(reference)
        if ("error" in (reference as object)) {
          failures++
          expect(indexed, `${round}/${evaluation}`).toStrictEqual(reference)
        } else {
          matched += (reference as { matches: unknown[] }).matches.length
          expect(indexed, `${round}/${evaluation}`).toStrictEqual({ ...(reference as object), trace: [] })
        }
        skipped += set.rules.length - currentCandidates(set, data, at.getTime()).length
      }
    }
    expect(failures).toBeGreaterThan(100)
    expect(matched).toBeGreaterThan(1_000)
    expect(skipped).toBeGreaterThan(50_000)
  }, 120_000)
})
