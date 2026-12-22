/**
 * The compiled and indexed paths against the interpreter, which stays the reference: seeded random predicates, policy
 * bundles and rows. A verified bundle takes the compiled, indexed path; a spread copy of the same policies is interpreted
 * and scanned, so every decision, evidence list, error and getter read must come out the same on both.
 */
import { describe, expect, it } from "vitest"
import { bindAbacSecurityDigest } from "../abacBundleIntegrity"
import { evaluateAbacActionForCollection, evaluateAbacRecordAction, evaluateAbacRecordCapability } from "../abacDecision"
import { evaluateWriteAccessForRecordDetailed } from "../abacWrite"
import { assertPolicyWritableFields, resolveFieldReadOverrides } from "../fieldAccess"
import { compilePredicate, isCompilable } from "../compiledPredicate"
import { candidatePolicies } from "../policyIndex"
import { policiesForAction } from "../abacReadScope"
import { evaluatePredicate, evaluatePredicateTruth } from "../evaluatePredicate"
import type { PredicateNode, PredicateOp } from "../predicate"
import type { NormalizedAbacPolicy, VerifiedAbacPolicyBundle } from "../abacTypes"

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

const FIELDS = ["a", "b", "c", "d", "constructor"] as const
const OPS: readonly PredicateOp[] = ["eq", "neq", "contains", "startsWith", "endsWith", "isEmpty", "isNotEmpty", "gt", "lt", "gte", "lte", "isTrue", "isFalse", "isNull", "isNotNull", "in", "includesAny", "includesAll", "between"]

/** What a verified bundle may hold: plain JSON data. */
const PLAIN = ["", "a", "A", "ab", "1", "0", "true", "2026-01-01", "2026-01-01T00:00:00Z", "2026-01-01T05:30:00+05:30", "2026-13-01", "2026-01-01T00:00:00.0001Z", "\u{1F600}", "￿", 0, -0, 1, 2.5, -1, 100, 9007199254740993, true, false, null] as const

/** Everything a row (or an unverified predicate) may hold, hostile values included. */
const WILD: ReadonlyArray<() => unknown> = [
  ...PLAIN.map((value) => () => value),
  () => undefined, () => Number.NaN, () => Number.POSITIVE_INFINITY, () => 1n, () => 100n, () => 9007199254740993n,
  () => new Date("2026-01-01T00:00:00Z"), () => new Date("2025-12-31T23:59:59.999Z"), () => new Date(Number.NaN),
  () => [], () => ["a"], () => [1, "a", null], () => ({}), () => ({ from: 1 }), () => Symbol("s"), () => () => 1,
  // A codec value: not a primitive, so incomparable unless the field hydrates it.
  () => new (class Decimal { toString() { return "1" } })(),
]

function randomPredicate(random: Random, value: () => unknown, depth = 0): PredicateNode {
  const roll = random()
  if (depth < 3 && roll < 0.35) return { kind: pick(random, ["and", "or"] as const), filters: Array.from({ length: Math.floor(random() * 4) }, () => randomPredicate(random, value, depth + 1)) }
  if (depth < 3 && roll < 0.45) return { kind: "not", filter: randomPredicate(random, value, depth + 1) }
  if (roll < 0.48) return { kind: "literal", value: random() < 0.5 }
  const op = pick(random, OPS)
  const list = () => Array.from({ length: Math.floor(random() * 4) }, value)
  const expected = op === "in" || op === "includesAny" || op === "includesAll" ? (random() < 0.9 ? list() : value())
    : op === "between" ? (random() < 0.8 ? { ...(random() < 0.8 ? { from: value() } : {}), ...(random() < 0.8 ? { to: value() } : {}) } : value())
      : value()
  return { kind: "condition", field: pick(random, FIELDS), op, ...(random() < 0.05 ? {} : { value: expected as never }) }
}

/** A row with missing fields, inherited names and, now and then, a getter that records being read or throws. */
function randomRow(random: Random, reads: string[], getters: boolean): Record<string, unknown> {
  const row: Record<string, unknown> = random() < 0.1 ? Object.create(null) as Record<string, unknown> : {}
  for (const field of FIELDS) {
    const roll = random()
    if (roll < 0.2) continue
    const value = pick(random, WILD)()
    if (getters && roll > 0.9) {
      const fails = random() < 0.5
      Object.defineProperty(row, field, { enumerable: true, get: () => { reads.push(field); if (fails) throw new RangeError(`read ${field}`); return value } })
    } else Object.defineProperty(row, field, { enumerable: true, writable: true, configurable: true, value })
  }
  return row
}

/** A call's result or error, and the getters it read, in order. */
function observe(reads: string[], call: () => unknown): unknown {
  reads.length = 0
  try {
    return { result: call(), reads: [...reads] }
  } catch (error) {
    const thrown = error as Error & { code?: unknown; details?: unknown }
    return { error: [thrown.name, thrown.message, thrown.code, thrown.details], reads: [...reads] }
  }
}

describe("a compiled predicate against the interpreter", () => {
  it("agrees on seeded random predicates and hostile rows, errors and read order included", () => {
    const random = seeded(20260101)
    const reads: string[] = []
    let decided = 0
    for (let predicateNumber = 0; predicateNumber < 6000; predicateNumber++) {
      const wild = predicateNumber % 2 === 0
      const predicate = randomPredicate(random, () => wild ? pick(random, WILD)() : pick(random, PLAIN))
      const compiled = compilePredicate(predicate)
      expect(compiled).not.toBeNull()
      for (let rowNumber = 0; rowNumber < 25; rowNumber++) {
        const row = randomRow(random, reads, true)
        const expected = observe(reads, () => evaluatePredicateTruth(row, predicate))
        const actual = observe(reads, () => compiled!(row))
        expect(actual, JSON.stringify([predicateNumber, rowNumber])).toStrictEqual(expected)
        decided++
      }
    }
    expect(decided).toBe(150_000)
  }, 120_000)

  const boundary: ReadonlyArray<readonly [PredicateOp, unknown]> = OPS.flatMap((op) =>
    [...PLAIN, undefined, Number.NaN, 5n, new Date("2026-01-01T00:00:00Z"), [null], ["a", null], [1, 2], [], { from: 1, to: 2 }, {}].map((value) => [op, value] as const))

  it("agrees for every operator with every kind of constant against every kind of value", () => {
    const actuals = WILD.map((make) => make())
    for (const [op, value] of boundary) {
      const predicate = { kind: "condition", field: "a", op, value } as PredicateNode
      const compiled = compilePredicate(predicate)!
      for (const actual of [...actuals, "absent"]) {
        const row = actual === "absent" ? {} : { a: actual }
        expect(observe([], () => compiled(row)), `${op} ${String(value)} ${String(actual)}`).toStrictEqual(observe([], () => evaluatePredicateTruth(row, predicate)))
      }
    }
  })

  it("leaves to the interpreter whatever it does not fully understand", () => {
    const condition = { kind: "condition", field: "a", op: "eq", value: 1 } as PredicateNode
    const nested = (levels: number) => { let node = condition; for (let i = 0; i < levels; i++) node = { kind: "not", filter: node }; return node }
    expect(compilePredicate({ kind: "xor" } as never)).toBeNull()
    expect(compilePredicate(null as never)).toBeNull()
    expect(compilePredicate({ kind: "condition", field: "a", op: "matches" } as never)).toBeNull()
    expect(compilePredicate({ kind: "condition", field: 1, op: "eq" } as never)).toBeNull()
    expect(compilePredicate({ kind: "and", filters: "x" } as never)).toBeNull()
    expect(compilePredicate({ kind: "and", filters: [condition, { kind: "xor" }] } as never)).toBeNull()
    expect(compilePredicate({ kind: "not", filter: { kind: "xor" } } as never)).toBeNull()
    expect(compilePredicate({ kind: "condition", get field(): string { throw new Error("hostile") } } as never)).toBeNull()
    expect(compilePredicate(nested(256))).not.toBeNull()
    expect(compilePredicate(nested(257))).toBeNull()
  })
})

/** A bundle is digested as canonical JSON, which refuses integers beyond the safe range. */
const BINDABLE = PLAIN.filter((value) => typeof value !== "number" || !Number.isInteger(value) || Number.isSafeInteger(value))

const conditions = { version: 2 as const, systemScope: { logic: "AND" as const, conditions: [] }, userFilters: { logic: "AND" as const, conditions: [] } }

function randomPolicy(random: Random, id: number, keyed: boolean): NormalizedAbacPolicy {
  const fields = () => Object.fromEntries(FIELDS.filter(() => random() < 0.5).map((field) => [field, pick(random, ["allow", "omit", "mask"] as const)]))
  const rest = randomPredicate(random, () => pick(random, BINDABLE))
  const lead: PredicateNode = { kind: "condition", field: pick(random, ["a", "b"]), op: "eq", value: pick(random, ["a", "ab", "1", 1, 0, true, false, ""]) }
  // `value` may be absent (never undefined) in a bindable tree.
  const when: PredicateNode = keyed && random() < 0.85 ? (random() < 0.3 ? lead : { kind: "and", filters: [{ kind: "and", filters: [lead, rest] }, rest] }) : rest
  return {
    source: { policyId: `p${id}`, scopeType: "tenant_default" }, moduleKey: "m", effect: random() < 0.75 ? "allow" : "deny", priority: Math.floor(random() * 4),
    payload: {
      actions: random() < 0.9 ? ["read", "update"] : ["create", "delete"], capabilities: random() < 0.5 ? ["export"] : [], conditions,
      ...(random() < 0.7 ? { fieldAccess: { read: fields(), ...(random() < 0.5 ? { write: FIELDS.filter(() => random() < 0.5) } : {}) } } : {}),
    },
    compiledConditions: when,
  }
}

const bind = (policies: NormalizedAbacPolicy[]) =>
  bindAbacSecurityDigest({ mode: "tenant", moduleKey: "m", context: {}, defaultEffect: "deny", fieldCatalog: {}, policies })

/** The same content as objects the compiler has never seen: interpreted, and every list scanned. */
const copyOf = (bundle: VerifiedAbacPolicyBundle) => ({ ...bundle, policies: bundle.policies.map((policy) => ({ ...policy })) })

describe("a verified bundle against the interpreted copy of it", () => {
  it("decides, explains, projects, refuses and rechecks the same on seeded random bundles and rows", async () => {
    const random = seeded(7)
    const reads: string[] = []
    let skipped = 0
    for (let round = 0; round < 120; round++) {
      const size = pick(random, [1, 3, 15, 16, 40, 120])
      const bundle = await bind(Array.from({ length: size }, (_, id) => randomPolicy(random, id, round % 3 !== 0)))
      const reference = copyOf(bundle)
      expect(bundle.policies.every(isCompilable)).toBe(true)
      expect(reference.policies.some(isCompilable)).toBe(false)
      evaluateAbacActionForCollection({ bundle, action: "read" })
      const scope = evaluateAbacActionForCollection({ bundle, action: "read" }).scope
      const required: PredicateNode = { kind: "and", filters: [{ kind: "condition", field: "c", op: "isNotNull" }, scope] }
      const interpreted = structuredClone(required)
      for (let rowNumber = 0; rowNumber < 30; rowNumber++) {
        const record = randomRow(random, reads, rowNumber % 2 === 0)
        const both = (label: string, call: (side: typeof reference) => unknown) =>
          expect(observe(reads, () => call(bundle)), `${label} ${round}/${rowNumber}`).toStrictEqual(observe(reads, () => call(reference)))
        both("action", (side) => evaluateAbacRecordAction({ bundle: side, action: "read", record }))
        both("unknown action", (side) => evaluateAbacRecordAction({ bundle: side, action: "none", record }))
        both("capability", (side) => evaluateAbacRecordCapability({ bundle: side, capability: "export", record }))
        for (const action of ["update", "create"]) {
          both(`write ${action}`, (side) => evaluateWriteAccessForRecordDetailed({ policies: side.policies, moduleKey: "m", action, record }))
          both(`fields ${action}`, (side) => assertPolicyWritableFields({ policies: side.policies, moduleKey: "m", action, record }))
        }
        both("field read", (side) => resolveFieldReadOverrides({ policies: side.policies, moduleKey: "m", record }))
        expect(observe(reads, () => evaluatePredicate(record, required)), `recheck ${round}/${rowNumber}`).toStrictEqual(observe(reads, () => evaluatePredicate(record, interpreted)))
        skipped += policiesForAction(bundle, "read").length - candidatePolicies(policiesForAction(bundle, "read"), record).length
      }
    }
    // The index did leave policies out, so the agreement above covers it.
    expect(skipped).toBeGreaterThan(5_000)
  }, 120_000)
})
