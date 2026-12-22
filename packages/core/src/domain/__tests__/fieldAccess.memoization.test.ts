import { describe, expect, it, vi } from "vitest"
import { bindAbacSecurityDigest } from "../abacBundleIntegrity"
import type { NormalizedAbacPolicy } from "../abacTypes"
import { FIELD_READ_DEFAULT_KEY, resolveFieldReadOverrides, selectFieldReadPolicies, type FieldReadOverride } from "../fieldAccess"
import { evaluatePredicateTruth } from "../evaluatePredicate"
import { Predicate, type PredicateNode } from "../predicate"

/** The 0.9 resolution, copied verbatim, as the oracle the memoized resolution must agree with for every row. */
const RESTRICTIVENESS = { allow: 0, mask: 1, omit: 2 } as const
function legacy(policies: NormalizedAbacPolicy[], moduleKey: string, record: Record<string, unknown>): Record<string, FieldReadOverride> {
  const matches = selectFieldReadPolicies(policies, moduleKey).sort((left, right) => right.priority - left.priority)
    .filter((policy) => {
      const truth = evaluatePredicateTruth(record, policy.compiledConditions)
      return truth === true || (truth === null && policy.effect !== "allow")
    })
  const overrides: Record<string, FieldReadOverride> = {}
  const priorities = new Map<string, number>()
  const allowlistPriority = matches.find((policy) => policy.effect === "allow")?.priority
  const allowlists = matches.filter((policy) => policy.effect === "allow" && policy.priority === allowlistPriority).map((policy) => policy.payload.fieldAccess?.read ?? {})
  const outsideAllowlist = (field: string) => allowlists.some((read) => !Object.hasOwn(read, field))
  if (allowlistPriority !== undefined) {
    overrides[FIELD_READ_DEFAULT_KEY] = "omit"
    for (const field of Object.keys(record)) if (outsideAllowlist(field)) { overrides[field] = "omit"; priorities.set(field, allowlistPriority) }
  }
  for (const policy of matches) {
    for (const [field, mode] of Object.entries(policy.payload.fieldAccess?.read ?? {})) {
      const implicitlyOmitted = !priorities.has(field) && allowlistPriority !== undefined && policy.priority <= allowlistPriority && outsideAllowlist(field)
      const previousPriority = implicitlyOmitted ? allowlistPriority : priorities.get(field)
      if (previousPriority !== undefined && previousPriority > policy.priority) continue
      const incoming = policy.effect === "deny" ? "omit" : mode
      if (previousPriority === policy.priority) {
        const existing = implicitlyOmitted ? "omit" : overrides[field]
        if (existing !== undefined && RESTRICTIVENESS[existing] >= RESTRICTIVENESS[incoming]) continue
        overrides[field] = incoming
        continue
      }
      overrides[field] = incoming
      priorities.set(field, policy.priority)
    }
  }
  return overrides
}

/** mulberry32: a small deterministic generator, so a failing scenario is reproducible from its seed. */
function seededRandom(seed: number): () => number {
  let state = seed >>> 0
  return () => {
    state = (state + 0x6d2b79f5) >>> 0
    let t = state
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

const MODULE = "m"
const FIELDS = ["id", "title", "status", "owner", "ranking", "secret", "body"] as const
const conditions = { version: 2 as const, systemScope: { logic: "AND" as const, conditions: [] }, userFilters: { logic: "AND" as const, conditions: [] } }
const whens: PredicateNode[] = [
  Predicate.alwaysTrue(), Predicate.eq("status", "open"), Predicate.neq("owner", "ann"), Predicate.isNull("owner"), Predicate.gt("ranking", 5),
  Predicate.not(Predicate.or(Predicate.isNull("owner"), Predicate.eq("status", "closed"))), Predicate.in("status", ["open", "held"]), Predicate.eq("ghost", 1),
]
const modes = ["allow", "mask", "omit"] as const

function randomPolicies(next: () => number): NormalizedAbacPolicy[] {
  const count = 1 + Math.floor(next() * 5)
  return Array.from({ length: count }, (_, index) => {
    const read: Record<string, "allow" | "mask" | "omit"> = {}
    const named = FIELDS.filter(() => next() < 0.4)
    for (const field of named) read[field] = modes[Math.floor(next() * 3)]!
    if (next() < 0.1) read[FIELD_READ_DEFAULT_KEY] = "omit"
    return {
      source: { policyId: `p${index}`, scopeType: "tenant_default" }, moduleKey: next() < 0.9 ? MODULE : "other", effect: next() < 0.3 ? "deny" : "allow",
      priority: 1 + Math.floor(next() * 4), payload: { actions: ["read"], capabilities: [], conditions, fieldAccess: { read } }, compiledConditions: whens[Math.floor(next() * whens.length)]!,
    } satisfies NormalizedAbacPolicy
  })
}
function randomRecord(next: () => number): Record<string, unknown> {
  const pick = <T>(values: readonly T[]) => values[Math.floor(next() * values.length)]!
  const record: Record<string, unknown> = {}
  for (const field of FIELDS) if (next() < 0.85) record[field] = field === "ranking" ? pick([1, 6, 9, null]) : field === "status" ? pick(["open", "closed", "held", null]) : field === "owner" ? pick(["ann", "bob", null]) : `${field}-${Math.floor(next() * 3)}`
  return record
}

const bundleOf = (policies: NormalizedAbacPolicy[]) => bindAbacSecurityDigest({ mode: "tenant", moduleKey: MODULE, policies, context: {}, defaultEffect: "deny", fieldCatalog: {} })

describe("field-read resolution of a verified bundle agrees with the 0.9 resolution for every row", () => {
  it("over random policy sets and rows, on first use and on every reuse", async () => {
    const next = seededRandom(20260901)
    let reused = 0
    for (let scenario = 0; scenario < 150; scenario += 1) {
      const bundle = await bundleOf(randomPolicies(next))
      const rows = Array.from({ length: 40 }, () => randomRecord(next))
      for (let pass = 0; pass < 2; pass += 1) {
        for (const record of rows) {
          const expected = legacy(bundle.policies as NormalizedAbacPolicy[], MODULE, record)
          const actual = resolveFieldReadOverrides({ policies: bundle.policies as NormalizedAbacPolicy[], moduleKey: MODULE, record })
          expect(actual).toEqual(expected)
          expect(Object.entries(actual)).toEqual(Object.entries(expected))
          if (pass === 1) reused += 1
        }
      }
    }
    expect(reused).toBeGreaterThan(5000)
  })

  it("agrees for an unverified, mutable policy list too, and sees a change to it", () => {
    const next = seededRandom(7)
    for (let scenario = 0; scenario < 60; scenario += 1) {
      const policies = randomPolicies(next)
      for (const record of Array.from({ length: 20 }, () => randomRecord(next))) expect(resolveFieldReadOverrides({ policies, moduleKey: MODULE, record })).toEqual(legacy(policies, MODULE, record))
    }
    const policies = [{ ...randomPolicies(() => 0.5)[0]!, moduleKey: MODULE }]
    const record = { id: "1", secret: "x" }
    const before = resolveFieldReadOverrides({ policies, moduleKey: MODULE, record })
    policies.push({ ...policies[0]!, priority: 99, effect: "deny", payload: { ...policies[0]!.payload, fieldAccess: { read: { id: "omit" } } } })
    expect(resolveFieldReadOverrides({ policies, moduleKey: MODULE, record })).not.toEqual(before)
  })

  it("hands every row its own object: changing one answer changes neither the next row nor the cached decision", async () => {
    const policy: NormalizedAbacPolicy = { source: { policyId: "p", scopeType: "tenant_default" }, moduleKey: MODULE, effect: "allow", priority: 1, payload: { actions: ["read"], capabilities: [], conditions, fieldAccess: { read: { secret: "mask" } } }, compiledConditions: Predicate.alwaysTrue() }
    const bundle = await bundleOf([policy])
    const record = { id: "1", secret: "s" }
    const first = resolveFieldReadOverrides({ policies: bundle.policies as NormalizedAbacPolicy[], moduleKey: MODULE, record })
    ;(first as Record<string, string>).secret = "allow"
    ;(first as Record<string, string>).injected = "allow"
    const second = resolveFieldReadOverrides({ policies: bundle.policies as NormalizedAbacPolicy[], moduleKey: MODULE, record })
    expect(second).toEqual(legacy(bundle.policies as NormalizedAbacPolicy[], MODULE, record))
    expect(second).not.toBe(first)
  })

  it("keys the decision by the fields a row has when an allowlist applies, including names that look like separators", async () => {
    const policy: NormalizedAbacPolicy = { source: { policyId: "p", scopeType: "tenant_default" }, moduleKey: MODULE, effect: "allow", priority: 1, payload: { actions: ["read"], capabilities: [], conditions, fieldAccess: { read: { id: "allow" } } }, compiledConditions: Predicate.alwaysTrue() }
    const bundle = await bundleOf([policy])
    for (const record of [{ id: "1" }, { id: "1", a: 1 }, { id: "1", "a\u0000b": 1 }, { id: "1", a: 1, b: 2 }, { id: "1", "a\",\"b": 1 }, { id: "1" }]) {
      expect(resolveFieldReadOverrides({ policies: bundle.policies as NormalizedAbacPolicy[], moduleKey: MODULE, record })).toEqual(legacy(bundle.policies as NormalizedAbacPolicy[], MODULE, record))
    }
  })

  it("does not grow without bound when rows keep presenting new field shapes", async () => {
    const policy: NormalizedAbacPolicy = { source: { policyId: "p", scopeType: "tenant_default" }, moduleKey: MODULE, effect: "allow", priority: 1, payload: { actions: ["read"], capabilities: [], conditions, fieldAccess: { read: { id: "allow" } } }, compiledConditions: Predicate.alwaysTrue() }
    const bundle = await bundleOf([policy])
    for (let shape = 0; shape < 600; shape += 1) {
      const record = { id: "1", [`f${shape}`]: 1 }
      expect(resolveFieldReadOverrides({ policies: bundle.policies as NormalizedAbacPolicy[], moduleKey: MODULE, record })).toEqual(legacy(bundle.policies as NormalizedAbacPolicy[], MODULE, record))
    }
  })
})

describe("a verified bundle's field-read decisions are computed once per distinct outcome", () => {
  /** Resolving a decision reads each applying policy's read map with Object.entries; a reused decision does not. */
  const resolutions = (run: () => void): number => {
    const spy = vi.spyOn(Object, "entries")
    try { run(); return spy.mock.calls.length } finally { spy.mockRestore() }
  }
  const policy = (read: Record<string, "allow" | "mask" | "omit">, priority: number, when: PredicateNode = Predicate.alwaysTrue()): NormalizedAbacPolicy =>
    ({ source: { policyId: `p${priority}`, scopeType: "tenant_default" }, moduleKey: MODULE, effect: "allow", priority, payload: { actions: ["read"], capabilities: [], conditions, fieldAccess: { read } }, compiledConditions: when })

  it("reuses the decision of rows with the same applying policies, and computes it again for rows that differ", async () => {
    const bundle = await bundleOf([policy({ secret: "mask" }, 1), policy({ body: "omit" }, 2, Predicate.eq("status", "open"))])
    const policies = bundle.policies as NormalizedAbacPolicy[]
    const open = { id: "1", status: "open", secret: "a", body: "b" }
    const closed = { id: "2", status: "closed", secret: "a", body: "b" }
    expect(resolutions(() => resolveFieldReadOverrides({ policies, moduleKey: MODULE, record: open }))).toBeGreaterThan(0)
    expect(resolutions(() => { for (let n = 0; n < 5; n += 1) resolveFieldReadOverrides({ policies, moduleKey: MODULE, record: { ...open, id: `o${n}` } }) })).toBe(0)
    expect(resolutions(() => resolveFieldReadOverrides({ policies, moduleKey: MODULE, record: closed }))).toBeGreaterThan(0)
    expect(resolutions(() => resolveFieldReadOverrides({ policies, moduleKey: MODULE, record: { ...closed, id: "3" } }))).toBe(0)
  })

  it("keys the decision by the row's fields only when an allowlist applies", async () => {
    const withAllowlist = await bundleOf([policy({ id: "allow" }, 1)])
    const noAllowlist = await bundleOf([policy({ secret: "mask" }, 1, Predicate.eq("status", "open"))])
    const resolve = (bundle: Awaited<ReturnType<typeof bundleOf>>, record: Record<string, unknown>) => resolveFieldReadOverrides({ policies: bundle.policies as NormalizedAbacPolicy[], moduleKey: MODULE, record })
    resolve(withAllowlist, { id: "1", a: 1 })
    expect(resolutions(() => resolve(withAllowlist, { id: "2", a: 2 }))).toBe(0)
    expect(resolutions(() => resolve(withAllowlist, { id: "3", b: 3 }))).toBeGreaterThan(0)
    // A row that does not match the (non-allow-listing) policy decides identically whatever fields it has.
    resolve(noAllowlist, { id: "1", status: "closed", a: 1 })
    expect(resolutions(() => { resolve(noAllowlist, { id: "2", status: "closed", b: 2 }); resolve(noAllowlist, { id: "3", status: "closed" }) })).toBe(0)
  })

  it("stops remembering new decisions at 256 and never serves a wrong one", async () => {
    const bundle = await bundleOf([policy({ id: "allow" }, 1)])
    const resolve = (record: Record<string, unknown>) => resolveFieldReadOverrides({ policies: bundle.policies as NormalizedAbacPolicy[], moduleKey: MODULE, record })
    for (let shape = 0; shape < 256; shape += 1) resolve({ id: "1", [`f${shape}`]: 1 })
    expect(resolutions(() => { for (let shape = 0; shape < 256; shape += 1) resolve({ id: "1", [`f${shape}`]: 1 }) })).toBe(0)
    resolve({ id: "1", extra: 1 })
    expect(resolutions(() => resolve({ id: "1", extra: 1 }))).toBeGreaterThan(0)
  })
})
