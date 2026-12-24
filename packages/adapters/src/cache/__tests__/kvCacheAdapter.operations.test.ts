import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { CacheAdapterError } from "@xonava/core/cache"
import { ValidationError } from "@xonava/core/domain"
import { KV_MAX_TAG_MEMBERS, KV_MIN_EXPIRATION_TTL_SECONDS, KvCacheAdapter } from "../kvCacheAdapter"

type PutOptions = { expirationTtl?: number } | undefined

/** Map-backed KV namespace with the Cloudflare surface the adapter uses, plus call recording. */
class FakeKv {
  readonly store = new Map<string, string>()
  readonly puts: Array<{ key: string; value: string; options: PutOptions }> = []
  readonly deletes: string[] = []
  readonly lists: Array<{ prefix?: string; cursor?: string; limit?: number } | undefined> = []
  pageSize = 1_000
  failOn: "get" | "put" | "delete" | "list" | undefined
  failKey: string | undefined
  readonly boom = new Error("kv boom")

  private maybeFail(op: "get" | "put" | "delete" | "list", key?: string): void {
    if (this.failOn === op && (this.failKey === undefined || this.failKey === key)) throw this.boom
  }

  get(key: string, options?: { type: "json" }): Promise<unknown> {
    try {
      // The adapter always reads JSON; a call without that option would return text on the real namespace.
      if (options?.type !== "json") throw new Error("kv.get without { type: 'json' }")
      this.maybeFail("get", key)
    } catch (error) {
      return Promise.reject(error as Error)
    }
    const raw = this.store.get(key)
    return Promise.resolve(raw === undefined ? null : (JSON.parse(raw) as unknown))
  }

  put(key: string, value: string, options?: PutOptions): Promise<void> {
    try {
      this.maybeFail("put", key)
    } catch (error) {
      return Promise.reject(error as Error)
    }
    this.puts.push({ key, value, options })
    this.store.set(key, value)
    return Promise.resolve()
  }

  delete(key: string): Promise<void> {
    try {
      this.maybeFail("delete", key)
    } catch (error) {
      return Promise.reject(error as Error)
    }
    this.deletes.push(key)
    this.store.delete(key)
    return Promise.resolve()
  }

  list(options?: { prefix?: string; cursor?: string; limit?: number }): Promise<{
    keys: Array<{ name: string }>
    list_complete: boolean
    cursor?: string
  }> {
    try {
      this.maybeFail("list")
    } catch (error) {
      return Promise.reject(error as Error)
    }
    this.lists.push(options)
    const all = [...this.store.keys()].filter((k) => k.startsWith(options?.prefix ?? "")).sort()
    const remaining = options?.cursor === undefined ? all : all.filter((k) => k > (options.cursor as string))
    const page = remaining.slice(0, this.pageSize)
    const done = remaining.length <= this.pageSize
    return Promise.resolve({ keys: page.map((name) => ({ name })), list_complete: done, ...(done ? {} : { cursor: page[page.length - 1] as string }) })
  }

  seed(key: string, value: unknown): void {
    this.store.set(key, JSON.stringify(value))
  }

  json(key: string): unknown {
    const raw = this.store.get(key)
    return raw === undefined ? undefined : (JSON.parse(raw) as unknown)
  }
}

function setup() {
  const kv = new FakeKv()
  return { kv, cache: new KvCacheAdapter(kv as never) }
}

beforeEach(() => {
  vi.useFakeTimers()
  vi.setSystemTime(1_000_000)
})
afterEach(() => {
  vi.useRealTimers()
})

describe("KvCacheAdapter reads", () => {
  it("returns plain JSON entries (not written by this adapter) untouched", async () => {
    const { kv, cache } = setup()
    kv.seed("__cache__:a", "text")
    kv.seed("__cache__:b", 42)
    kv.seed("__cache__:c", [1, 2])
    kv.seed("__cache__:d", { x: 1 })
    kv.seed("__cache__:e", { $cacheEnvelope: 2, v: "no" })
    kv.seed("__cache__:f", true)
    kv.seed("__cache__:g", { $cacheEnvelope: "1", v: "no" })
    expect(await cache.get("a")).toBe("text")
    expect(await cache.get("b")).toBe(42)
    expect(await cache.get("c")).toEqual([1, 2])
    expect(await cache.get("d")).toEqual({ x: 1 })
    expect(await cache.get("e")).toEqual({ $cacheEnvelope: 2, v: "no" })
    expect(await cache.get("f")).toBe(true)
    expect(await cache.get("g")).toEqual({ $cacheEnvelope: "1", v: "no" })
    expect(await cache.has("c")).toBe(true)
  })

  it("decodes enveloped values and returns undefined for a missing key", async () => {
    const { kv, cache } = setup()
    kv.seed("__cache__:k", { $cacheEnvelope: 1, v: { $cache: "BigInt", v: "12" } })
    expect(await cache.get("k")).toBe(12n)
    expect(await cache.get("missing")).toBeUndefined()
    expect(await cache.has("missing")).toBe(false)
  })

  it("keeps an envelope without an expiry forever", async () => {
    const { cache } = setup()
    await cache.set("k", "v")
    vi.setSystemTime(Date.now() + 10 ** 12)
    expect(await cache.get("k")).toBe("v")
  })

  it("expires an envelope exactly at its logical expiry and leaves the removal to KV", async () => {
    const { kv, cache } = setup()
    await cache.set("k", "v", 5_000)
    vi.setSystemTime(1_000_000 + 4_999)
    expect(await cache.get("k")).toBe("v")
    expect(kv.deletes).toEqual([])
    vi.setSystemTime(1_000_000 + 5_000)
    expect(await cache.get("k")).toBeUndefined()
    expect(await cache.has("k")).toBe(false)
    expect(kv.deletes).toEqual([])
    // Deleting it reports that there was nothing to delete, and still deletes.
    expect(await cache.delete("k")).toBe(false)
    expect(kv.deletes).toEqual(["__cache__:k"])
  })

  it("wraps read failures with the operation and the cause", async () => {
    const { kv, cache } = setup()
    kv.failOn = "get"
    for (const [op, run] of [["get", () => cache.get("k")], ["has", () => cache.has("k")], ["delete", () => cache.delete("k")]] as const) {
      const failure = await run().catch((error: unknown) => error)
      expect(failure).toBeInstanceOf(CacheAdapterError)
      expect((failure as CacheAdapterError).operation).toBe(`kv.${op}`)
      const cause = (failure as CacheAdapterError).cause
      expect(cause).toBe(kv.boom)
    }
  })
})

describe("KvCacheAdapter reserved keys", () => {
  it.each(["__tag__:x", "__revision__:x"])("rejects %s everywhere a caller key is accepted", async (key) => {
    const { cache } = setup()
    for (const run of [() => cache.get(key), () => cache.set(key, 1), () => cache.delete(key), () => cache.has(key), () => cache.addToTag("t", key)]) {
      const failure = await run().catch((error: unknown) => error)
      expect(failure).toBeInstanceOf(ValidationError)
      expect((failure as Error).message).toBe("Cache key collides with a reserved internal key prefix")
    }
  })

  it.each(['__generation__:"1":k', "__generation__:x", "__generation__:", "__tag__x", "__revisionx", "_generation__:x", "plain"])("accepts %s", async (key) => {
    const { cache } = setup()
    await cache.set(key, "v")
    expect(await cache.get(key)).toBe("v")
  })

  it("lets a non-string key through to the store", async () => {
    const { kv, cache } = setup()
    kv.seed("__cache__:123", "num")
    expect(await cache.get(123 as never)).toBe("num")
  })
})

describe("KvCacheAdapter writes", () => {
  it("stores one envelope with its version, without options when no ttl is given", async () => {
    const { kv, cache } = setup()
    await cache.set("k", { a: 1 })
    expect(kv.puts.map((p) => [p.key, p.options])).toEqual([["__cache__:k", undefined]])
    expect(kv.json("__cache__:k")).toEqual({ $cacheEnvelope: 1, v: { a: 1 }, r: expect.stringMatching(/^[0-9a-f-]{36}$/) as string })
  })

  it.each([
    [1_500, 60],
    [60_000, 60],
    [60_001, 61],
    [120_000, 120],
    [125_001, 126],
  ])("maps ttl %i ms to expirationTtl %i s for the entry", async (ttlMs, seconds) => {
    const { kv, cache } = setup()
    await cache.set("k", 1, ttlMs)
    expect(kv.puts.map((p) => p.options)).toEqual([{ expirationTtl: seconds }])
    expect((kv.json("__cache__:k") as { e: number }).e).toBe(1_000_000 + ttlMs)
    expect(KV_MIN_EXPIRATION_TTL_SECONDS).toBe(60)
  })

  it("validates the ttl before writing anything", async () => {
    const { kv, cache } = setup()
    await expect(cache.set("k", 1, 0)).rejects.toThrow("Cache ttlMs must be a positive safe integer")
    expect(kv.puts).toEqual([])
  })

  it("does not wrap serialization errors as adapter failures", async () => {
    const { cache } = setup()
    await expect(cache.set("k", () => 1)).rejects.not.toBeInstanceOf(CacheAdapterError)
  })

  it("wraps a failing put", async () => {
    const { kv, cache } = setup()
    kv.failOn = "put"
    const failure = await cache.set("k", 1).catch((error: unknown) => error)
    expect(failure).toBeInstanceOf(CacheAdapterError)
    expect((failure as CacheAdapterError).operation).toBe("kv.set")
    expect((failure as CacheAdapterError).cause).toBe(kv.boom)
  })

  it("delete removes the value and reports prior existence; a miss is still deleted", async () => {
    const { kv, cache } = setup()
    await cache.set("k", 1)
    expect(await cache.delete("k")).toBe(true)
    expect(kv.deletes).toEqual(["__cache__:k"])
    expect(kv.store.size).toBe(0)
    expect(await cache.delete("k")).toBe(false)
    expect(kv.deletes).toEqual(["__cache__:k", "__cache__:k"])
  })

  it("delete removes the revision key of a 0.11 entry only where that key has no TTL", async () => {
    const { kv, cache } = setup()
    kv.seed("__cache__:forever", { $cacheEnvelope: 1, v: 1 })
    kv.seed("__cache__:timed", { $cacheEnvelope: 1, v: 1, e: 2_000_000 })
    kv.seed("__cache__:plain", "not an envelope")
    for (const key of ["forever", "timed", "plain"]) expect(await cache.delete(key)).toBe(true)
    expect(kv.deletes).toEqual(["__cache__:forever", "__cache__:__revision__:forever", "__cache__:timed", "__cache__:plain"])
  })

  it("wraps a failing delete", async () => {
    const { kv, cache } = setup()
    kv.failOn = "delete"
    const failure = await cache.delete("k").catch((error: unknown) => error)
    expect((failure as CacheAdapterError).operation).toBe("kv.delete")
    expect((failure as CacheAdapterError).cause).toBe(kv.boom)
  })
})

describe("KvCacheAdapter clear", () => {
  it("deletes cache-namespace keys across pages, keeping generation counters", async () => {
    const { kv, cache } = setup()
    kv.pageSize = 2
    kv.seed("__cache__:a", { $cacheEnvelope: 1, v: 1 })
    kv.seed("__cache__:b", { $cacheEnvelope: 1, v: 2 })
    kv.seed("__cache__:__tag__:t", ["a"])
    kv.seed("__cache__:__revision__:a", "r")
    kv.seed('__cache__:__generation__:"gen":x', { $cacheEnvelope: 1, v: 3 })
    kv.seed("__cachegen__:t", "current")
    kv.seed("other", "outside")
    await cache.clear()
    expect([...kv.store.keys()].sort()).toEqual(["__cachegen__:t", "other"])
    expect(kv.lists).toHaveLength(3)
    expect(kv.lists[0]).toEqual({ prefix: "__cache__:" })
    expect(kv.lists[1]).toEqual({ cursor: expect.stringMatching(/^__cache__:/) as string, prefix: "__cache__:" })
  })

  it("lists once with the prefix when everything fits one page", async () => {
    const { kv, cache } = setup()
    kv.seed("__cache__:a", 1)
    await cache.clear()
    expect(kv.lists).toEqual([{ prefix: "__cache__:" }])
    expect(kv.store.size).toBe(0)
  })

  it.each(["list", "delete"] as const)("wraps a failing %s", async (op) => {
    const { kv, cache } = setup()
    kv.seed("__cache__:a", 1)
    kv.failOn = op
    const failure = await cache.clear().catch((error: unknown) => error)
    expect((failure as CacheAdapterError).operation).toBe("kv.clear")
    expect((failure as CacheAdapterError).cause).toBe(kv.boom)
  })
})

describe("KvCacheAdapter tags", () => {
  const versionOf = (kv: FakeKv, key: string) => (kv.json(`__cache__:${key}`) as { r: string }).r

  it("lists a value once per write, with the version it had", async () => {
    const { kv, cache } = setup()
    await cache.set("a", 1)
    await cache.addToTag("t", "a")
    const first = versionOf(kv, "a")
    expect(kv.json("__cache__:__tag__:t")).toEqual([{ key: "__cache__:a", revision: "", r: first }])
    const putsBefore = kv.puts.length
    await cache.addToTag("t", "a")
    expect(kv.puts).toHaveLength(putsBefore)
    await cache.set("a", 2)
    expect(versionOf(kv, "a")).not.toBe(first)
    await cache.set("b", 1)
    await cache.addToTag("t", "b")
    await cache.addToTag("t", "a")
    expect(kv.json("__cache__:__tag__:t")).toEqual([
      { key: "__cache__:b", revision: "", r: versionOf(kv, "b") },
      { key: "__cache__:a", revision: "", r: versionOf(kv, "a") },
    ])
    expect((await cache.getTagKeys("t")).sort()).toEqual(["a", "b"])
  })

  it("rewrites the list for a value without a version, so a stale list cannot leave it out", async () => {
    const { kv, cache } = setup()
    kv.seed("__cache__:__tag__:t", ["old"])
    await cache.addToTag("t", "fresh")
    expect(kv.json("__cache__:__tag__:t")).toEqual([{ key: "__cache__:old", revision: "" }, { key: "__cache__:fresh", revision: "" }])
    const before = kv.puts.length
    await cache.addToTag("t", "old")
    expect(kv.puts).toHaveLength(before + 1)
    expect(kv.json("__cache__:__tag__:t")).toEqual([{ key: "__cache__:fresh", revision: "" }, { key: "__cache__:old", revision: "" }])
  })

  it("rewrites a member that 0.11 wrote for the same key, so that 0.11 will delete it", async () => {
    const { kv, cache } = setup()
    await cache.set("a", 1)
    const r = versionOf(kv, "a")
    kv.seed("__cache__:__tag__:t", [{ key: "__cache__:a", revision: "x", r }])
    await cache.addToTag("t", "a")
    expect(kv.json("__cache__:__tag__:t")).toEqual([{ key: "__cache__:a", revision: "", r }])
  })

  it("keeps only the newest KV_MAX_TAG_MEMBERS members", async () => {
    const { kv, cache } = setup()
    kv.seed("__cache__:__tag__:t", Array.from({ length: KV_MAX_TAG_MEMBERS }, (_, i) => `k${i}`))
    await cache.addToTag("t", "newest")
    const members = kv.json("__cache__:__tag__:t") as Array<{ key: string }>
    expect(members).toHaveLength(KV_MAX_TAG_MEMBERS)
    expect(members[0]?.key).toBe("__cache__:k1")
    expect(members.at(-1)?.key).toBe("__cache__:newest")
  })

  it("maxTagMembers lowers the tag list length", async () => {
    const kv = new FakeKv()
    const cache = new KvCacheAdapter(kv as never, { maxTagMembers: 3 })
    for (const key of ["a", "b", "c", "d"]) await cache.addToTag("t", key)
    expect((kv.json("__cache__:__tag__:t") as Array<{ key: string }>).map((member) => member.key)).toEqual(["__cache__:b", "__cache__:c", "__cache__:d"])
  })

  it("getTagKeys returns logical keys, tolerates string members and an absent tag", async () => {
    const { kv, cache } = setup()
    expect(await cache.getTagKeys("none")).toEqual([])
    kv.seed("__cache__:__tag__:t", ["plain", { key: "__cache__:ns", revision: "r" }, { key: "bare", revision: "r" }])
    expect(await cache.getTagKeys("t")).toEqual(["plain", "ns", "bare"])
  })

  it("deleteTag removes the listed values but not one rewritten since it was tagged, then the list", async () => {
    const { kv, cache } = setup()
    for (const key of ["same", "moved", "old011"]) await cache.set(key, 1)
    await cache.addToTag("t", "same")
    await cache.addToTag("t", "moved")
    await cache.set("moved", 2)
    kv.seed("__cache__:plainmember", "x")
    kv.seed("__cache__:__tag__:t", [...(kv.json("__cache__:__tag__:t") as unknown[]), "plainmember", { key: "__cache__:old011", revision: "x" }])
    kv.deletes.length = 0
    await cache.deleteTag("t")
    expect(kv.store.has("__cache__:moved")).toBe(true)
    // A member 0.11 wrote also has a revision key, which may have no TTL.
    expect(kv.deletes).toEqual(["__cache__:same", "__cache__:plainmember", "__cache__:old011", "__cache__:__revision__:old011", "__cache__:__tag__:t"])
  })

  it("deleteTag on an unknown tag writes nothing", async () => {
    const { kv, cache } = setup()
    await cache.deleteTag("none")
    expect(kv.deletes).toEqual([])
  })

  it.each(["addToTag", "getTagKeys", "deleteTag"] as const)("%s wraps store failures", async (op) => {
    const { kv, cache } = setup()
    kv.seed("__cache__:__tag__:t", [{ key: "__cache__:a", revision: "r" }])
    kv.failOn = "get"
    const run = op === "addToTag" ? () => cache.addToTag("t", "a") : op === "getTagKeys" ? () => cache.getTagKeys("t") : () => cache.deleteTag("t")
    const failure = await run().catch((error: unknown) => error)
    expect((failure as CacheAdapterError).operation).toBe(`kv.${op}`)
    expect((failure as CacheAdapterError).cause).toBe(kv.boom)
  })
})

describe("KvCacheAdapter tag generations", () => {
  it("reports 0 when neither counter exists", async () => {
    const { kv, cache } = setup()
    expect(await cache.getTagGeneration("t")).toBe("0")
    expect(kv.puts).toEqual([])
  })

  it("advances a single counter that reads back unchanged", async () => {
    const { kv, cache } = setup()
    const generation = await cache.advanceTagGeneration("t")
    expect(generation).toMatch(/^1000000:[0-9a-f-]{36}$/)
    expect(kv.puts.map((p) => p.key)).toEqual(["__cachegen__:t"])
    expect(kv.json("__cachegen__:t")).toBe(generation)
    expect(await cache.getTagGeneration("t")).toBe(generation)
    expect(await cache.advanceTagGeneration("t")).not.toBe(generation)
  })

  it("ignores the `__generation__:` counters of earlier releases", async () => {
    const { kv, cache } = setup()
    kv.seed("__cache__:__generation__:t", "earlier-gen")
    expect(await cache.getTagGeneration("t")).toBe("0")
    kv.seed("__cachegen__:t", "cur")
    expect(await cache.getTagGeneration("t")).toBe("cur")
  })

  it("ignores non-string counter values", async () => {
    const { kv, cache } = setup()
    kv.seed("__cachegen__:t", 5)
    kv.seed("__cache__:__generation__:t", { a: 1 })
    expect(await cache.getTagGeneration("t")).toBe("0")
  })

  it("wraps read and advance failures", async () => {
    const { kv, cache } = setup()
    kv.failOn = "get"
    let failure = await cache.getTagGeneration("t").catch((error: unknown) => error)
    expect((failure as CacheAdapterError).operation).toBe("kv.getTagGeneration")
    expect((failure as CacheAdapterError).cause).toBe(kv.boom)
    kv.failOn = "put"
    failure = await cache.advanceTagGeneration("t").catch((error: unknown) => error)
    expect((failure as CacheAdapterError).operation).toBe("kv.advanceTagGeneration")
    expect((failure as CacheAdapterError).cause).toBe(kv.boom)
  })

  it("advertises eventual generations with shared coherence", () => {
    expect(setup().cache.capabilities).toEqual({ tagGenerationConsistency: "eventual", coherenceScope: "shared" })
  })
})
