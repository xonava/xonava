import { describe, expect, it } from "vitest"
import { evaluatePredicate, evaluatePredicateTruth, MAX_PREDICATE_EVALUATION_DEPTH } from "../evaluatePredicate"
import { Predicate, type PredicateNode } from "../predicate"
import { ValidationError } from "../errors"

/** Parity: a frozen predicate takes the cached paths; the same predicate, unfrozen, takes the original ones. */
function deepFreeze<T>(node: T): T {
  if (node && typeof node === "object" && !Object.isFrozen(node)) {
    Object.freeze(node)
    for (const child of Object.values(node as object)) deepFreeze(child)
  }
  return node
}
const thaw = <T,>(value: T): T => structuredClone(value)

const actuals: unknown[] = ["a", "b", "", "A", 1, 2, 0, -0, 1.5, Number.NaN, Infinity, 10n, 1n, true, false, null, undefined, new Date("2024-01-01T00:00:00Z"), "2024-01-01", "2024-01-01T00:00:00Z", ["a"], { a: 1 }]
const lists: Array<Array<string | number | boolean | null | bigint>> = [
  [], ["a", "b"], ["a", null], [1, 2], [0], [1, null, 3], ["a", 1], ["2024-01-01T00:00:00Z"], [Infinity], [Number.NaN, 1], [true, false], [null], ["a", "b", "c", "d", "e", "f"], [10 as never],
]

describe("in lists: Set lookup against the list scan", () => {
  it("gives the same truth (TRUE, FALSE, UNKNOWN) for every value kind against every list shape", () => {
    for (const list of lists) {
      const predicate = Predicate.in("x", list as never) as PredicateNode
      const frozen = deepFreeze(thaw(predicate))
      const plain = thaw(predicate)
      expect(Object.isFrozen((frozen as { value: object }).value)).toBe(true)
      for (const actual of actuals) {
        const record = { x: actual }
        expect(evaluatePredicateTruth(record, frozen), `${JSON.stringify(list)} vs ${String(actual)}`).toBe(evaluatePredicateTruth(record, plain))
        expect(evaluatePredicateTruth(record, frozen)).toBe(evaluatePredicateTruth(record, frozen))
      }
    }
  })

  it("never indexes a list that is not frozen, so a changed list is seen", () => {
    const list = ["a", "b"]
    const predicate = Predicate.in("x", list as never)
    expect(evaluatePredicate({ x: "c" }, predicate)).toBe(false)
    list.push("c")
    expect(evaluatePredicate({ x: "c" }, predicate)).toBe(true)
  })

  it("keeps null members ignored and an all-null list false", () => {
    const frozen = deepFreeze(thaw(Predicate.in("x", ["a", null] as never)))
    expect(evaluatePredicateTruth({ x: "a" }, frozen)).toBe(true)
    expect(evaluatePredicateTruth({ x: "z" }, frozen)).toBe(false)
    expect(evaluatePredicateTruth({ x: null }, frozen)).toBe(null)
  })
})

function nest(depth: number, leaf: PredicateNode): PredicateNode {
  let node = leaf
  for (let level = 0; level < depth; level++) node = level % 2 === 0 ? Predicate.not(node) : Predicate.and(node)
  return node
}

describe("the depth limit holds on the cached path", () => {
  const leaf = Predicate.eq("a", 1) as PredicateNode
  const tooDeep = nest(MAX_PREDICATE_EVALUATION_DEPTH + 5, leaf)
  const atLimit = nest(MAX_PREDICATE_EVALUATION_DEPTH - 2, leaf)

  it("refuses a too-deep skipped sibling for every record, frozen or not, repeatedly", () => {
    for (const make of [(n: PredicateNode) => n, (n: PredicateNode) => deepFreeze(thaw(n))]) {
      const shortCircuitAnd = make(Predicate.and(Predicate.eq("a", 2), tooDeep))
      const shortCircuitOr = make(Predicate.or(Predicate.eq("a", 1), tooDeep))
      for (let repeat = 0; repeat < 3; repeat++) {
        expect(() => evaluatePredicate({ a: 1 }, shortCircuitAnd)).toThrow(ValidationError)
        expect(() => evaluatePredicate({ a: 1 }, shortCircuitOr)).toThrow(ValidationError)
        expect(() => evaluatePredicate({ a: 1 }, shortCircuitOr)).toThrow(`Predicate nesting exceeds ${MAX_PREDICATE_EVALUATION_DEPTH} levels`)
      }
    }
  })

  it("accepts a skipped sibling within the limit, frozen or not, and the same answer", () => {
    for (const make of [(n: PredicateNode) => n, (n: PredicateNode) => deepFreeze(thaw(n))]) {
      const p = make(Predicate.and(Predicate.eq("a", 2), atLimit))
      expect(evaluatePredicate({ a: 1 }, p)).toBe(false)
      expect(evaluatePredicate({ a: 1 }, p)).toBe(false)
    }
  })

  it("measures a frozen parent over an unfrozen child", () => {
    const child = nest(MAX_PREDICATE_EVALUATION_DEPTH + 5, leaf)
    const parent = Object.freeze({ kind: "or", filters: Object.freeze([Predicate.eq("a", 1), child]) }) as PredicateNode
    expect(() => evaluatePredicate({ a: 1 }, parent)).toThrow(ValidationError)
  })

  it("refuses a frozen tree deeper than the stack could recurse without overflowing", () => {
    // Built bottom-up and frozen level by level, so the test itself never recurses.
    let huge: PredicateNode = Object.freeze(thaw(leaf))
    for (let level = 0; level < 50_000; level++) huge = Object.freeze(Predicate.not(huge))
    expect(() => evaluatePredicate({ a: 1 }, Predicate.or(Predicate.eq("a", 1), huge))).toThrow(ValidationError)
  })
})

/** An array whose element reads are counted: a lookup that uses the cached Set reads none. */
function counted<T>(items: T[]): { list: T[]; reads: () => number } {
  let reads = 0
  const list = new Proxy(Object.freeze(items) as T[], { get: (target, key, receiver) => { if (typeof key === "string" && /^\d+$/.test(key)) reads++; return Reflect.get(target, key, receiver) } })
  return { list, reads: () => reads }
}

describe("the cached paths are the ones taken", () => {
  it("reads a frozen homogeneous list once, then answers from the Set", () => {
    for (const items of [["a", "b", "c", "d", "e", "f"], [1, 2, 3, 4, 5, 6], ["a", null, "c", "d", "e", "f"]] as Array<Array<string | number | null>>) {
      const { list, reads } = counted(items)
      const predicate = { kind: "condition", field: "x", op: "in", value: list } as unknown as PredicateNode
      const sample = typeof items.find((item) => item !== null) === "string" ? ["a", "zz"] : [2, 99]
      for (const value of sample) evaluatePredicateTruth({ x: value }, predicate)
      const afterWarmUp = reads()
      expect(afterWarmUp).toBeGreaterThan(0)
      for (const value of [...sample, ...sample]) evaluatePredicateTruth({ x: value }, predicate)
      // The emptiness check reads the first member of each call; a scan of six members would read at least six.
      expect(reads() - afterWarmUp).toBeLessThanOrEqual(4)
    }
  })

  it("keeps scanning a mixed list, a list with NaN, and a value of another kind", () => {
    for (const [items, value] of [[["a", 1], "b"], [[1, Number.NaN], 5], [["a", "b"], 1], [[1, 2], "1"]] as Array<[Array<string | number>, unknown]>) {
      const { list, reads } = counted(items)
      const predicate = { kind: "condition", field: "x", op: "in", value: list } as unknown as PredicateNode
      evaluatePredicateTruth({ x: value }, predicate)
      const first = reads()
      evaluatePredicateTruth({ x: value }, predicate)
      expect(reads()).toBeGreaterThan(first)
    }
  })

  it("measures a frozen skipped subtree once", () => {
    let reads = 0
    const deep = nest(100, Predicate.eq("a", 1) as PredicateNode)
    const watched = new Proxy(deepFreeze(thaw(deep)) as object, { get: (target, key, receiver) => { reads++; return Reflect.get(target, key, receiver) } }) as PredicateNode
    const predicate = Object.freeze({ kind: "or", filters: Object.freeze([Predicate.eq("a", 1), watched]) }) as PredicateNode
    expect(evaluatePredicate({ a: 1 }, predicate)).toBe(true)
    const first = reads
    expect(first).toBeGreaterThan(0)
    for (let i = 0; i < 3; i++) expect(evaluatePredicate({ a: 1 }, predicate)).toBe(true)
    expect(reads).toBe(first)
  })
})

describe("the depth boundary is the same on every path", () => {
  const leaf = Predicate.eq("a", 1) as PredicateNode
  const frozenParent = (child: PredicateNode) => Object.freeze({ kind: "or", filters: Object.freeze([Predicate.eq("a", 1), child]) }) as PredicateNode
  const looseParent = (child: PredicateNode) => ({ kind: "or", filters: [Predicate.eq("a", 1), child] }) as PredicateNode
  it.each([
    ["unfrozen parent, unfrozen child", looseParent, (n: PredicateNode) => n],
    ["frozen parent, unfrozen child", frozenParent, (n: PredicateNode) => n],
    ["frozen parent, frozen child", frozenParent, (n: PredicateNode) => deepFreeze(thaw(n))],
    ["unfrozen parent, frozen child", looseParent, (n: PredicateNode) => deepFreeze(thaw(n))],
  ])("%s: a skipped sibling of height %i is accepted and one level more is refused", (_name, parent, make) => {
    // The sibling sits one level below the root, so a height of MAX - 1 reaches MAX exactly.
    const ok = parent(make(nest(MAX_PREDICATE_EVALUATION_DEPTH - 1, leaf)))
    const tooDeep = parent(make(nest(MAX_PREDICATE_EVALUATION_DEPTH, leaf)))
    for (let repeat = 0; repeat < 2; repeat++) {
      expect(evaluatePredicate({ a: 1 }, ok)).toBe(true)
      expect(() => evaluatePredicate({ a: 1 }, tooDeep)).toThrow(ValidationError)
    }
  })

  it("does not trust a frozen node over a child that can still change", () => {
    const child = { kind: "not", filter: leaf } as { kind: "not"; filter: PredicateNode }
    const skipped = Object.freeze({ kind: "and", filters: Object.freeze([child]) }) as PredicateNode
    const predicate = frozenParent(skipped)
    for (let repeat = 0; repeat < 2; repeat++) expect(evaluatePredicate({ a: 1 }, predicate)).toBe(true)
    child.filter = nest(MAX_PREDICATE_EVALUATION_DEPTH + 10, leaf)
    expect(() => evaluatePredicate({ a: 1 }, predicate)).toThrow(ValidationError)
    // The same holds when the frozen node's own list is the part that can change.
    const list = [child]
    child.filter = leaf
    const openList = frozenParent(Object.freeze({ kind: "and", filters: list }) as PredicateNode)
    expect(evaluatePredicate({ a: 1 }, openList)).toBe(true)
    list.push({ kind: "not", filter: nest(MAX_PREDICATE_EVALUATION_DEPTH + 10, leaf) })
    expect(() => evaluatePredicate({ a: 1 }, openList)).toThrow(ValidationError)
  })

  it("counts every nesting kind: a branch of and, or and not alike", () => {
    const mixed = (levels: number): PredicateNode => { let node = leaf; for (let i = 0; i < levels; i++) node = [Predicate.not, (n: PredicateNode) => Predicate.and(n), (n: PredicateNode) => Predicate.or(n)][i % 3]!(node); return node }
    for (const make of [(n: PredicateNode) => n, (n: PredicateNode) => deepFreeze(thaw(n))]) {
      expect(evaluatePredicate({ a: 1 }, frozenParent(make(mixed(MAX_PREDICATE_EVALUATION_DEPTH - 1))))).toBe(true)
      expect(() => evaluatePredicate({ a: 1 }, frozenParent(make(mixed(MAX_PREDICATE_EVALUATION_DEPTH))))).toThrow(ValidationError)
    }
  })
})
