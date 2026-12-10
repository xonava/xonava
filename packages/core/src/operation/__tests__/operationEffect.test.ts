import { describe, expect, it } from "vitest"
import { ConfigurationError, UntypedEffectError } from "../../domain"
import { MAX_EFFECT_NAME_LENGTH, assertIssuedOperationEffect, commitOnlyEffect, isIssuedOperationEffect, retrySafeEffect } from "../operationEffect"

const noop = async () => undefined

describe("effect descriptors", () => {
  it("issues frozen descriptors that carry their kind, name and run", () => {
    const retrySafe = retrySafeEffect({ name: "invalidate", run: noop })
    const commitOnly = commitOnlyEffect({ name: "notify", run: noop })
    expect(retrySafe).toMatchObject({ kind: "framework.operation-effect", effectKind: "retry-safe", name: "invalidate", run: noop })
    expect(commitOnly).toMatchObject({ kind: "framework.operation-effect", effectKind: "commit-only", name: "notify", run: noop })
    expect(Object.isFrozen(retrySafe)).toBe(true)
    expect(Object.isFrozen(commitOnly)).toBe(true)
    expect(isIssuedOperationEffect(retrySafe)).toBe(true)
    expect(isIssuedOperationEffect(commitOnly)).toBe(true)
    expect(() => assertIssuedOperationEffect(commitOnly)).not.toThrow()
    expect(() => { (commitOnly as { effectKind: string }).effectKind = "retry-safe" }).toThrow(TypeError)
  })

  it("issues a distinct descriptor per call", () => {
    expect(retrySafeEffect({ name: "a", run: noop })).not.toBe(retrySafeEffect({ name: "a", run: noop }))
  })

  it.each([
    ["no entry", undefined],
    ["a null entry", null],
    ["a missing name", { run: noop }],
    ["an empty name", { name: "", run: noop }],
    ["a non-string name", { name: 7, run: noop }],
    ["a name past the bound", { name: "x".repeat(MAX_EFFECT_NAME_LENGTH + 1), run: noop }],
    ["a missing run", { name: "x" }],
    ["a non-function run", { name: "x", run: "boom" }],
  ])("refuses %s when issuing either kind", (_label, entry) => {
    expect(() => retrySafeEffect(entry as never)).toThrow(ConfigurationError)
    expect(() => commitOnlyEffect(entry as never)).toThrow(ConfigurationError)
  })

  it("accepts a name of exactly the maximum length", () => {
    expect(retrySafeEffect({ name: "x".repeat(MAX_EFFECT_NAME_LENGTH), run: noop }).name).toHaveLength(MAX_EFFECT_NAME_LENGTH)
  })
})

describe("effect descriptor forgery", () => {
  const issued = commitOnlyEffect({ name: "notify", run: noop })
  const forgeries: Array<[string, unknown]> = [
    ["a literal", { kind: "framework.operation-effect", effectKind: "commit-only", name: "notify", run: noop }],
    ["a frozen literal", Object.freeze({ kind: "framework.operation-effect", effectKind: "commit-only", name: "notify", run: noop })],
    ["a spread copy", { ...issued }],
    ["a frozen spread copy", Object.freeze({ ...issued })],
    ["an Object.assign copy", Object.assign({}, issued)],
    ["a JSON round trip", JSON.parse(JSON.stringify(issued))],
    ["a prototype-derived object", Object.create(issued)],
    ["a frozen prototype-derived object", Object.freeze(Object.create(issued))],
    ["a proxy of an issued effect", new Proxy(issued, {})],
    ["a retry-safe relabel of a copy", { ...issued, effectKind: "retry-safe" }],
    ["a plain function", noop],
    ["a string", "commit-only"],
    ["null", null],
    ["undefined", undefined],
    ["a number", 1],
  ]

  it.each(forgeries)("refuses %s", (_label, value) => {
    expect(isIssuedOperationEffect(value)).toBe(false)
    expect(() => assertIssuedOperationEffect(value)).toThrow(UntypedEffectError)
  })

  it("refuses an object whose frozen state was never issued by core even if every field matches", () => {
    const lookalike = Object.freeze({ ...issued })
    expect(Object.isFrozen(lookalike)).toBe(true)
    expect(isIssuedOperationEffect(lookalike)).toBe(false)
  })
})
