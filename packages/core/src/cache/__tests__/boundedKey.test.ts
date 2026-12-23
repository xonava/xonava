import { createHash } from "node:crypto"
import { describe, expect, it } from "vitest"
import { MAX_CACHE_KEY_BYTES, buildBoundedKey, buildKey, serializeCacheKeyPart } from "../cache"

const key = (part: unknown, scope = "s", prefix = "p") => buildBoundedKey(prefix, () => scope, part)
const long = "a b ".repeat(400)
const sha = (value: string) => createHash("sha256").update(value).digest("hex")

describe("buildBoundedKey", () => {
  it("is byte-identical to buildKey up to the limit and digests only the query part past it", () => {
    // `p:s:%7B%22q%22%3A%22` and `%22%7D` are 25 bytes; the value fills the rest exactly.
    const overhead = buildKey("p", "s", serializeCacheKeyPart({ q: "" })).length
    const exact = { q: "x".repeat(MAX_CACHE_KEY_BYTES - overhead) }
    expect(key(exact)).toBe(buildKey("p", "s", serializeCacheKeyPart(exact)))
    expect(key(exact)).toHaveLength(MAX_CACHE_KEY_BYTES)
    const over = { q: `${exact.q}x` }
    expect(key(over)).toBe(`p:s:sha256%3A${sha(JSON.stringify(over))}`)
  })

  it("keeps different queries, scopes and prefixes apart, whatever the order of the properties", () => {
    const keys = [key({ q: long }), key({ q: `${long}x` }), key({ q: long }, "tenant-b"), key({ q: long }, "policy-b"), key({ q: long }, "s", "other")]
    expect(new Set(keys).size).toBe(keys.length)
    expect(key({ a: long, b: 1 })).toBe(key({ b: 1, a: long }))
  })

  it("cannot be equalled by a literal part", () => {
    expect(key(`sha256:${sha(JSON.stringify({ q: long }))}`)).not.toBe(key({ q: long }))
  })

  it("answers undefined for what cannot be keyed", () => {
    const cyclic: Record<string, unknown> = {}
    cyclic.self = cyclic
    expect(key({ q: "x".repeat(MAX_CACHE_KEY_BYTES + 1) })).toBeUndefined()
    expect(key(Array.from({ length: 10_001 }, () => 1))).toBeUndefined()
    expect(key(cyclic)).toBeUndefined()
    expect(key(Array.from({ length: 200 }, () => Array.from({ length: 60 }, () => 1)))).toBeUndefined()
    expect(key({}, "x".repeat(MAX_CACHE_KEY_BYTES))).toBeUndefined()
    expect(key({}, "\ud800")).toBeUndefined()
    expect(buildBoundedKey("p", () => serializeCacheKeyPart("x".repeat(MAX_CACHE_KEY_BYTES + 1)), {})).toBeUndefined()
  })

  it("does not hide other failures", () => {
    expect(() => buildBoundedKey("p", () => { throw new TypeError("boom") }, {})).toThrow("boom")
  })

  it("accepts a digest key of exactly the limit and refuses one byte more", () => {
    const prefix = (length: number) => "p".repeat(length)
    const room = MAX_CACHE_KEY_BYTES - ":s:sha256%3A".length - 64
    expect(key({ q: long }, "s", prefix(room))).toHaveLength(MAX_CACHE_KEY_BYTES)
    expect(key({ q: long }, "s", prefix(room + 1))).toBeUndefined()
  })
})
