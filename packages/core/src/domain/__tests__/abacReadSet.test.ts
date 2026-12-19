import { describe, expect, it } from "vitest"
import type { NormalizedAbacPolicy } from "../abacTypes"
import type { PolicyFieldAccess } from "../abacPolicySchema"
import { collectPredicateFields, MAX_READ_SET_PREDICATE_NODES, resolveAbacReadSet } from "../abacReadSet"
import { Predicate, type PredicateNode } from "../predicate"

function policy(options: { effect?: "allow" | "deny"; actions?: string[]; moduleKey?: string; fieldAccess?: PolicyFieldAccess; when?: unknown } = {}): NormalizedAbacPolicy {
  return {
    source: { policyId: "p", scopeType: "tenant_default" },
    moduleKey: options.moduleKey ?? "m",
    effect: options.effect ?? "allow",
    priority: 100,
    payload: {
      actions: options.actions ?? ["read"],
      capabilities: [],
      conditions: { version: 2, systemScope: { logic: "AND", conditions: [] }, userFilters: { logic: "AND", conditions: [] } },
      ...(options.fieldAccess === undefined ? {} : { fieldAccess: options.fieldAccess }),
    },
    compiledConditions: (options.when ?? Predicate.alwaysTrue()) as PredicateNode,
  }
}

const columns = { id: {}, version: {}, name: {}, status: {}, owner: {}, secret: {}, payload: {}, createdAt: {} }
const resolve = (policies: NormalizedAbacPolicy[], requested: string[], required: string[] = ["id", "version"]) =>
  resolveAbacReadSet({ policies, moduleKey: "m", columns, requested, required })
const maskIf = (when: unknown, read: PolicyFieldAccess["read"] = { secret: "mask" }) => policy({ fieldAccess: { read }, when })

describe("collectPredicateFields", () => {
  it("names every field of every node kind", () => {
    const into = new Set<string>()
    const tree = Predicate.and(Predicate.eq("a", 1), Predicate.or(Predicate.isNull("b"), Predicate.not(Predicate.in("c", [1]))), Predicate.literal(true), Predicate.alwaysFalse())
    expect(collectPredicateFields(tree, into)).toBe(true)
    expect([...into].sort()).toEqual(["a", "b", "c"])
  })

  it.each([
    ["an unknown node kind", { kind: "regex", field: "a" }],
    ["a condition without a field", { kind: "condition", op: "eq" }],
    ["a condition with an empty field", { kind: "condition", field: "", op: "eq" }],
    ["a condition with a non-string field", { kind: "condition", field: 7, op: "eq" }],
    ["a group whose filters are not an array", { kind: "and", filters: { length: 0 } }],
    ["a negation without a child", { kind: "not" }],
    ["null", null],
    ["a primitive", "a"],
    ["a group with a hostile child", { kind: "or", filters: [Predicate.eq("a", 1), 5] }],
  ])("refuses %s", (_label, node) => {
    expect(collectPredicateFields(node, new Set())).toBe(false)
  })

  it("walks a very deep tree without overflowing the stack, and refuses one past the node cap", () => {
    let deep: PredicateNode = Predicate.eq("a", 1)
    for (let index = 0; index < MAX_READ_SET_PREDICATE_NODES - 1; index += 1) deep = Predicate.not(deep)
    expect(collectPredicateFields(deep, new Set())).toBe(true)
    expect(collectPredicateFields(Predicate.not(deep), new Set())).toBe(false)
  })

  it("refuses a cyclic tree", () => {
    const cycle: { kind: "not"; filter: unknown } = { kind: "not", filter: undefined }
    cycle.filter = cycle
    expect(collectPredicateFields(cycle, new Set())).toBe(false)
  })
})

describe("resolveAbacReadSet", () => {
  it("is the requested fields, the required columns and the columns of the read policies' conditions, sorted", () => {
    const result = resolve([maskIf(Predicate.eq("status", "open"))], ["name"])
    expect(result).toEqual({ kind: "pushdown", fields: ["id", "name", "status", "version"] })
  })

  it("does not add the fields a read map masks: only the columns its condition reads", () => {
    expect(resolve([maskIf(Predicate.alwaysTrue())], ["name"])).toEqual({ kind: "pushdown", fields: ["id", "name", "version"] })
  })

  it("includes the condition columns of every read policy, allow and deny, at any depth", () => {
    const policies = [
      maskIf(Predicate.and(Predicate.eq("status", "open"), Predicate.or(Predicate.isNull("owner"), Predicate.not(Predicate.eq("createdAt", "x"))))),
      policy({ effect: "deny", fieldAccess: { read: { payload: "omit" } }, when: Predicate.isTrue("secret") }),
    ]
    expect(resolve(policies, ["name"])).toEqual({ kind: "pushdown", fields: ["createdAt", "id", "name", "owner", "secret", "status", "version"] })
  })

  it("ignores policies that resolveFieldReadOverrides ignores: other modules, other actions, no read map", () => {
    const policies = [
      policy({ moduleKey: "other", fieldAccess: { read: { secret: "omit" } }, when: Predicate.eq("payload", 1) }),
      policy({ actions: ["update"], fieldAccess: { read: { secret: "omit" } }, when: Predicate.eq("payload", 1) }),
      policy({ when: Predicate.eq("payload", 1) }),
      policy({ fieldAccess: { write: ["name"] }, when: Predicate.eq("payload", 1) }),
    ]
    expect(resolve(policies, ["name"])).toEqual({ kind: "pushdown", fields: ["id", "name", "version"] })
  })

  it("reads a field that is requested and also the condition column once", () => {
    expect(resolve([maskIf(Predicate.eq("name", "x"))], ["name"])).toEqual({ kind: "pushdown", fields: ["id", "name", "version"] })
  })

  it("reads everything when nothing is requested", () => {
    expect(resolve([], [])).toEqual({ kind: "full", reason: "no-projection" })
  })

  it.each([
    ["a requested name that is not a column", [], ["nope"], "unknown-column"],
    ["a requested prototype key", [], ["__proto__"], "unknown-column"],
    ["a requested inherited member", [], ["constructor"], "unknown-column"],
    ["a requested toString", [], ["toString"], "unknown-column"],
    ["a condition column that is not a column", [maskIf(Predicate.eq("ghost", 1))], ["name"], "unknown-column"],
    ["a condition on a prototype key", [maskIf({ kind: "condition", field: "__proto__", op: "isNull" })], ["name"], "unknown-column"],
    ["an unreadable condition", [maskIf({ kind: "mystery" })], ["name"], "unresolved-condition"],
    ["a condition that is not an object", [maskIf(undefined as never)].map((p) => ({ ...p, compiledConditions: 5 as never })), ["name"], "unresolved-condition"],
  ] as const)("reads everything for %s", (_label, policies, requested, reason) => {
    expect(resolve([...policies], [...requested])).toEqual({ kind: "full", reason })
  })

  it("reads everything for a name that is not a string even when a column has that spelling", () => {
    const numeric = { ...columns, 5: {} }
    expect(resolveAbacReadSet({ policies: [], moduleKey: "m", columns: numeric, requested: [5 as never], required: [] })).toEqual({ kind: "full", reason: "unknown-column" })
    expect(resolveAbacReadSet({ policies: [], moduleKey: "m", columns: numeric, requested: ["name"], required: [5 as never] })).toEqual({ kind: "full", reason: "unknown-column" })
  })

  it("reads everything when a required column is not a column", () => {
    expect(resolve([], ["name"], ["id", "ghost"])).toEqual({ kind: "full", reason: "unknown-column" })
  })

  it("reads everything when the policies are not an array or a getter throws", () => {
    expect(resolveAbacReadSet({ policies: {} as never, moduleKey: "m", columns, requested: ["name"], required: [] })).toEqual({ kind: "full", reason: "unresolved-condition" })
    const hostile = maskIf(Predicate.alwaysTrue())
    Object.defineProperty(hostile, "compiledConditions", { get() { throw new Error("boom") } })
    expect(resolve([hostile], ["name"])).toEqual({ kind: "full", reason: "unresolved-condition" })
  })

  it("never widens past the declared columns: a spread or cast column map cannot add names", () => {
    const spread = { ...columns }
    expect(resolveAbacReadSet({ policies: [], moduleKey: "m", columns: spread, requested: ["name"], required: [] })).toEqual({ kind: "pushdown", fields: ["name"] })
    expect(resolveAbacReadSet({ policies: [], moduleKey: "m", columns: Object.create(columns) as never, requested: ["name"], required: [] })).toEqual({ kind: "full", reason: "unknown-column" })
  })

  it("is the same after a JSON round trip of the policies", () => {
    const policies = [maskIf(Predicate.and(Predicate.eq("status", "open"), Predicate.isNull("owner")))]
    const trip = JSON.parse(JSON.stringify(policies)) as NormalizedAbacPolicy[]
    expect(resolve(trip, ["name"])).toEqual(resolve(policies, ["name"]))
  })
})
