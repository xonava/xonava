import { describe, expect, it } from "vitest"
import { ConfigurationError, ConflictError, ValidationError } from "../../domain/errors"
import {
  createInMemoryQuotaStore, isStorableQuotaKey, MAX_QUOTA_KEY_LENGTH, MAX_QUOTA_PRUNE_LIMIT, quotaBucketId, quotaReceiptId, quotaRefusal, quotaRetentionPrune, quotaState, quotaWindowEnd,
  replayQuotaReceipt, validateQuotaInspection, validateQuotaPrune, type QuotaRequest,
} from "../index"

const subject = { scope: { kind: "tenant", tenantId: "t1" } } as const
const request: QuotaRequest = { quotaKey: "exports", subject, amount: 2, limit: 5, windowMs: 1000 }

describe("quota identities", () => {
  it("are stable: a change would lose every stored counter and receipt", () => {
    expect(quotaBucketId(request).slice(0, 8)).toBe("7208194b")
    expect(quotaReceiptId({ ...request, idempotencyKey: "k1" }).slice(0, 8)).toBe("09af712f")
  })

  it("differ by every part and hold no subject in the clear", () => {
    const ids = [
      quotaBucketId(request), quotaBucketId({ ...request, quotaKey: "imports" }), quotaBucketId({ ...request, windowMs: 1001 }), quotaBucketId({ ...request, subject: { ...subject, planKey: "pro" } }),
      quotaReceiptId({ ...request, idempotencyKey: "k1" }), quotaReceiptId({ ...request, idempotencyKey: "k2" }), quotaReceiptId({ ...request, quotaKey: "imports", idempotencyKey: "k1" }),
      quotaReceiptId({ ...request, subject: { ...subject, planKey: "pro" }, idempotencyKey: "k1" }),
    ]
    expect(new Set(ids).size).toBe(ids.length)
    for (const id of ids) expect(id).toMatch(/^[0-9a-f]{64}$/)
    expect(quotaBucketId({ ...request, limit: 9 })).toBe(ids[0])
  })

  it("refuse keys a database cannot keep exactly", () => {
    expect(isStorableQuotaKey("x".repeat(MAX_QUOTA_KEY_LENGTH))).toBe(true)
    expect(isStorableQuotaKey("😀")).toBe(true)
    for (const key of ["", " ", "x".repeat(MAX_QUOTA_KEY_LENGTH + 1), "a\0", "\ud800", 5, undefined]) {
      expect(isStorableQuotaKey(key)).toBe(false)
      expect(() => quotaBucketId({ ...request, quotaKey: key as string })).toThrow(/1 to 200 characters/)
      expect(() => quotaReceiptId({ ...request, quotaKey: key as string, idempotencyKey: "k" })).toThrow(ValidationError)
    }
    for (const idempotencyKey of ["", " ", "a\0", "\ud800", 5, undefined]) expect(() => quotaReceiptId({ ...request, idempotencyKey: idempotencyKey as string })).toThrow(/idempotency key must be/)
  })
})

describe("quota answers", () => {
  it("end a window at the next multiple of its length", () => {
    expect([0, 999, 1000, 1999].map((now) => quotaWindowEnd(now, 1000))).toEqual([1000, 1000, 2000, 2000])
  })

  it("show an open window, and an empty one when it is missing or over", () => {
    expect(quotaState(request, { used: 4, resetAt: 1000 }, 999)).toEqual({ allowed: true, used: 4, remaining: 1, resetAt: 1000 })
    expect(quotaState(request, { used: 5, resetAt: 1000 }, 999)).toEqual({ allowed: false, used: 5, remaining: 0, resetAt: 1000 })
    expect(quotaState(request, { used: 9, resetAt: 1000 }, 999)).toMatchObject({ allowed: false, remaining: 0 })
    expect(quotaState(request, { used: 4, resetAt: 1000 }, 1000)).toEqual({ allowed: true, used: 0, remaining: 5, resetAt: 2000 })
    expect(quotaState(request, undefined, 10)).toEqual({ allowed: true, used: 0, remaining: 5, resetAt: 1000 })
    expect(quotaRefusal(5, 7, 10)).toEqual({ allowed: false, used: 7, remaining: 0, resetAt: 10 })
  })

  it("repeat a receipt only for the same request", () => {
    const receipt = { bucket: "b", amount: 2, limit: 5, used: 3, resetAt: 9, released: false }
    expect(replayQuotaReceipt(request, "b", receipt)).toEqual({ allowed: true, used: 3, remaining: 2, resetAt: 9 })
    expect(() => replayQuotaReceipt(request, "other", receipt)).toThrow(ConflictError)
    expect(() => replayQuotaReceipt(request, "b", { ...receipt, amount: 1 })).toThrow(/already used with another/)
    expect(() => replayQuotaReceipt(request, "b", { ...receipt, limit: 6 })).toThrow(/already used with another/)
    expect(() => replayQuotaReceipt(request, "b", { ...receipt, released: true })).toThrow(/already given back/)
  })

  it("are checked when they come from inspect", () => {
    expect(validateQuotaInspection(request, { allowed: true, used: 0, remaining: 5, resetAt: 1 })).toEqual({ allowed: true, used: 0, remaining: 5, resetAt: 1 })
    expect(Object.isFrozen(validateQuotaInspection(request, { allowed: false, used: 8, remaining: 0, resetAt: 1 }))).toBe(true)
    const invalid: unknown[] = [
      null, undefined, "x", { allowed: true, used: -1, remaining: 6, resetAt: 1 }, { allowed: true, used: 0.5, remaining: 4.5, resetAt: 1 }, { allowed: true, used: 0, remaining: 5, resetAt: NaN },
      { allowed: false, used: 0, remaining: 5, resetAt: 1 }, { allowed: true, used: 5, remaining: 0, resetAt: 1 }, { allowed: true, used: 1, remaining: 5, resetAt: 1 }, { allowed: false, used: 8, remaining: -3, resetAt: 1 },
    ]
    for (const value of invalid) expect(() => validateQuotaInspection(request, value as never), JSON.stringify(value)).toThrow(ValidationError)
  })
})

describe("quota retention", () => {
  it("validates its window and limit", () => {
    expect(validateQuotaPrune({ olderThanMs: 0 })).toEqual({ olderThanMs: 0, limit: 1000 })
    expect(validateQuotaPrune({ olderThanMs: 5, limit: MAX_QUOTA_PRUNE_LIMIT })).toEqual({ olderThanMs: 5, limit: MAX_QUOTA_PRUNE_LIMIT })
    expect(validateQuotaPrune({ olderThanMs: 5, limit: 1 })).toMatchObject({ limit: 1 })
    for (const olderThanMs of [-1, 0.5, undefined]) expect(() => validateQuotaPrune({ olderThanMs: olderThanMs as number })).toThrow(/olderThanMs/)
    expect(() => validateQuotaPrune(undefined as never)).toThrow(ConfigurationError)
    for (const limit of [0, 1.5, MAX_QUOTA_PRUNE_LIMIT + 1]) expect(() => validateQuotaPrune({ olderThanMs: 0, limit })).toThrow(/from 1 to 10000/)
  })

  it("runs in a retention runner", async () => {
    let now = 0
    const store = createInMemoryQuotaStore({ now: () => now })
    await store.consume({ ...request, idempotencyKey: "k" })
    now = 5000
    const prune = quotaRetentionPrune(store, { olderThanMs: 4000, limit: 1 })
    expect(prune).toMatchObject({ name: "quota", limit: 1 })
    expect(await prune.count!(10)).toEqual({ count: 2, capped: false })
    expect(await prune.run(1)).toEqual({ deleted: 1 })
    expect(await prune.run(5)).toEqual({ deleted: 1 })
    expect(quotaRetentionPrune(store, { olderThanMs: 1, name: "quota:short" }).name).toBe("quota:short")
    const signal = new AbortController().signal
    const calls: unknown[][] = []
    const spy = { prune: async (...args: unknown[]) => { calls.push(args); return { deleted: 0 } } }
    const plain = quotaRetentionPrune(spy, { olderThanMs: 7 })
    expect(plain.count).toBeUndefined()
    await plain.run(3, { signal })
    expect(calls).toEqual([[{ olderThanMs: 7, limit: 3 }, { signal }]])
  })
})

describe("in-memory quota store", () => {
  it("checks its options", () => {
    expect(() => createInMemoryQuotaStore({ now: 5 as never })).toThrow(/epoch milliseconds/)
    for (const receiptTtlMs of [-1, 0.5]) expect(() => createInMemoryQuotaStore({ receiptTtlMs })).toThrow(/receiptTtlMs/)
  })

  it("starts a new window exactly at the edge, and stays in it when the clock steps back", async () => {
    let now = 999
    const store = createInMemoryQuotaStore({ now: () => now })
    expect(await store.consume({ ...request, amount: 5 })).toMatchObject({ allowed: true, resetAt: 1000 })
    now = 1000
    expect(await store.consume({ ...request, amount: 4 })).toMatchObject({ allowed: true, used: 4, resetAt: 2000 })
    now = 999
    expect(await store.consume(request)).toEqual({ allowed: false, used: 4, remaining: 1, resetAt: 2000 })
  })

  it("forgets finished windows and old keys on the way", async () => {
    let now = 0
    const store = createInMemoryQuotaStore({ now: () => now, receiptTtlMs: 100_000 })
    await store.consume({ ...request, idempotencyKey: "k" })
    now = 100_999
    await store.consume({ ...request, quotaKey: "other", windowMs: 1e12 })
    expect(await store.countPrunable({ olderThanMs: 0, cap: 10 })).toEqual({ count: 2, capped: false })
    // Due by now, but the last sweep was less than a minute ago.
    now = 160_998
    await store.consume({ ...request, quotaKey: "other", windowMs: 1e12, amount: 1 })
    expect(await store.countPrunable({ olderThanMs: 0, cap: 10 })).toMatchObject({ count: 2 })
    now = 160_999
    await store.consume({ ...request, quotaKey: "other", windowMs: 1e12, amount: 1 })
    expect(await store.countPrunable({ olderThanMs: 0, cap: 10 })).toMatchObject({ count: 0 })
  })

  it("gives nothing back once the window is over, even before a new one started", async () => {
    let now = 0
    const store = createInMemoryQuotaStore({ now: () => now })
    const key = { quotaKey: "exports", subject, idempotencyKey: "k" }
    await store.consume({ ...request, idempotencyKey: "k" })
    now = 1000
    expect(await store.release(key)).toEqual({ released: false })
    await store.consume({ ...request, idempotencyKey: "k2" })
    await store.consume({ ...request, idempotencyKey: "k3" })
    expect(await store.release({ ...key, idempotencyKey: "k2" })).toEqual({ released: true })
    expect(await store.inspect(request)).toMatchObject({ used: 2 })
  })
})
