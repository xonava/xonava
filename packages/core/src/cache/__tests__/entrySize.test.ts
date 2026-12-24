import { describe, expect, it } from "vitest"
import { exceedsEntryBytes } from "../entrySize"

/** The limit is exact: `bytes` fits and one byte less does not. */
function expectBytes(value: unknown, bytes: number) {
  expect(exceedsEntryBytes(value, bytes), `fits ${bytes}`).toBe(false)
  expect(exceedsEntryBytes(value, bytes - 1), `does not fit ${bytes - 1}`).toBe(true)
}
const jsonBytes = (value: unknown) => new TextEncoder().encode(JSON.stringify(value)).byteLength

describe("the size of a cache entry", () => {
  it.each([
    ["null", null], ["true", true], ["false", false], ["zero", 0], ["minus zero", -0], ["a fraction", -12.5], ["an exponent", 1e300], ["NaN", Number.NaN], ["Infinity", Infinity],
    ["an empty text", ""], ["text", "abc"], ["escapes", "a\"\\\n\u0001"], ["accents and emoji", "é😀日本"], ["a lone surrogate", "\ud800"],
    ["an empty array", []], ["one item", [1]], ["items", [1, "b", null]], ["holes", [undefined, , 1]],
    ["an empty object", {}], ["one member", { a: 1 }], ["members", { a: 1, "é\"": [{}], c: { d: "x" } }],
    ["absent members", { a: undefined, b: 1, c: undefined }], ["only absent members", { a: undefined }],
    ["a date", new Date(0)], ["toJSON", { toJSON: () => ({ a: 1 }) }], ["no prototype", Object.assign(Object.create(null) as object, { a: 1 })],
    ["a page", { rows: Array.from({ length: 50 }, (_, id) => ({ id, name: `row ${id}`, at: new Date(id) })), page: 1 }],
  ])("is the size of the JSON text: %s", (_name, value) => {
    expectBytes(value, jsonBytes(value))
  })

  it("counts what JSON has no form for", () => {
    expectBytes(12345678901234567890n, 22)
    expectBytes(new Set([1, "b"]), jsonBytes([1, "b"]))
    expectBytes(new Map([["a", 1], ["b", 2]]), jsonBytes([["a", 1], ["b", 2]]))
    expectBytes(new Map(), 2)
  })

  it.each([
    ["a function", () => 1], ["a symbol", Symbol("s")], ["a nested function", { a: () => 1 }], ["a class instance", new (class Row { a = 1 })()],
    ["a getter that throws", { get a() { throw new Error("no") } }],
  ])("treats %s as too large", (_name, value) => {
    expect(exceedsEntryBytes(value, Number.MAX_SAFE_INTEGER)).toBe(true)
  })

  it("treats a cycle as too large, under a small and an unreachable limit", () => {
    const direct: unknown[] = []
    direct.push(direct)
    const late: Record<string, unknown> = { a: 1 }
    late.b = [late]
    for (const cycle of [direct, late]) for (const limit of [100, Number.MAX_SAFE_INTEGER]) expect(exceedsEntryBytes(cycle, limit)).toBe(true)
  })

  it("refuses every smaller limit, also one that ends exactly after a member", () => {
    for (const value of [[1, 2, 3], { a: 1, b: 2, c: 3 }]) for (let limit = 1; limit < jsonBytes(value); limit++) expect(exceedsEntryBytes(value, limit), String(limit)).toBe(true)
  })

  it("stops at the limit", () => {
    let visited = 0
    const rows = Array.from({ length: 1_000 }, () => ({ get a() { visited++; return "0123456789" } }))
    expect(exceedsEntryBytes(rows, 100)).toBe(true)
    expect(visited).toBeLessThan(10)
    let read = 0
    const wide = Object.defineProperties({}, Object.fromEntries(Array.from({ length: 100 }, (_, i) => [`k${i}`, { enumerable: true, get: () => { read++; return 1 } }])))
    expect(exceedsEntryBytes(wide, 30)).toBe(true)
    expect(read).toBeLessThan(10)
  })
})
