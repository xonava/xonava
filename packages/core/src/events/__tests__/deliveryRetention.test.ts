import { describe, expect, it } from "vitest"
import { ConfigurationError } from "../../domain/errors"
import { MAX_DELIVERY_RETRY_DELAY_MS } from "../durability/delivery"
import { DEFAULT_DELIVERY_PRUNE_LIMIT, MAX_DELIVERY_PRUNE_LIMIT, MIN_INBOX_PROCESSED_TTL_MS, validateInboxPrune, validateOutboxPrune, validateOutboxTablePrune } from "../durability/deliveryRetention"

function message(fn: () => unknown): string {
  try {
    fn()
  } catch (error) {
    expect(error).toBeInstanceOf(ConfigurationError)
    return (error as Error).message
  }
  throw new Error("expected a ConfigurationError")
}

const LIMIT_MESSAGE = "Delivery prune limit must be an integer from 1 to 10000"

describe("delivery retention constants", () => {
  it("bounds inbox retention by the longest retry delay and limits batches", () => {
    expect(MIN_INBOX_PROCESSED_TTL_MS).toBe(MAX_DELIVERY_RETRY_DELAY_MS)
    expect(MIN_INBOX_PROCESSED_TTL_MS).toBe(604_800_000)
    expect(DEFAULT_DELIVERY_PRUNE_LIMIT).toBe(1000)
    expect(MAX_DELIVERY_PRUNE_LIMIT).toBe(10_000)
  })
})

describe("validateOutboxPrune", () => {
  it("accepts any positive retention and defaults the limit", () => {
    expect(validateOutboxPrune({ publishedTtlMs: 1 })).toEqual({ ttlMs: 1, limit: 1000 })
    expect(validateOutboxPrune({ publishedTtlMs: 5, limit: 1 })).toEqual({ ttlMs: 5, limit: 1 })
    expect(validateOutboxPrune({ publishedTtlMs: 5, limit: 10_000 }).limit).toBe(10_000)
    expect(Object.isFrozen(validateOutboxPrune({ publishedTtlMs: 1 }))).toBe(true)
  })

  it("refuses a retention that is not a positive safe integer", () => {
    for (const publishedTtlMs of [0, -1, 1.5, Number.NaN, Number.MAX_SAFE_INTEGER + 1, undefined as never]) {
      expect(message(() => validateOutboxPrune({ publishedTtlMs })), String(publishedTtlMs)).toBe("Outbox prune publishedTtlMs must be a positive safe integer")
    }
  })

  it("refuses a limit outside 1 to the maximum or not an integer", () => {
    for (const limit of [0, -1, 10_001, 2.5, Number.NaN, "3" as never]) expect(message(() => validateOutboxPrune({ publishedTtlMs: 1, limit })), String(limit)).toBe(LIMIT_MESSAGE)
  })
})

describe("validateInboxPrune", () => {
  it("accepts the minimum retention and defaults the limit", () => {
    expect(validateInboxPrune({ processedTtlMs: MIN_INBOX_PROCESSED_TTL_MS })).toEqual({ ttlMs: MIN_INBOX_PROCESSED_TTL_MS, limit: 1000 })
    expect(validateInboxPrune({ processedTtlMs: MIN_INBOX_PROCESSED_TTL_MS + 1, limit: 3 })).toEqual({ ttlMs: MIN_INBOX_PROCESSED_TTL_MS + 1, limit: 3 })
    expect(Object.isFrozen(validateInboxPrune({ processedTtlMs: MIN_INBOX_PROCESSED_TTL_MS }))).toBe(true)
  })

  it("refuses a retention shorter than the longest retry delay or not a safe integer", () => {
    for (const processedTtlMs of [MIN_INBOX_PROCESSED_TTL_MS - 1, 1, 0, MIN_INBOX_PROCESSED_TTL_MS + 0.5, Number.NaN, undefined as never]) {
      expect(message(() => validateInboxPrune({ processedTtlMs })), String(processedTtlMs)).toBe("Inbox prune processedTtlMs must be a safe integer of at least 604800000 ms, the longest retry delay")
    }
  })

  it("refuses an invalid limit", () => {
    for (const limit of [0, 10_001, 1.5]) expect(message(() => validateInboxPrune({ processedTtlMs: MIN_INBOX_PROCESSED_TTL_MS, limit })), String(limit)).toBe(LIMIT_MESSAGE)
  })
})

describe("validateOutboxTablePrune", () => {
  it("accepts any positive age and defaults the limit", () => {
    expect(validateOutboxTablePrune({ olderThanMs: 1 })).toEqual({ olderThanMs: 1, limit: 1000 })
    expect(validateOutboxTablePrune({ olderThanMs: 9, limit: 10_000 })).toEqual({ olderThanMs: 9, limit: 10_000 })
    expect(Object.isFrozen(validateOutboxTablePrune({ olderThanMs: 1 }))).toBe(true)
  })

  it("refuses an age that is not a positive safe integer, and an invalid limit", () => {
    for (const olderThanMs of [0, -1, 0.5, Number.NaN, undefined as never]) {
      expect(message(() => validateOutboxTablePrune({ olderThanMs })), String(olderThanMs)).toBe("Outbox table prune olderThanMs must be a positive safe integer")
    }
    for (const limit of [0, 10_001, 1.5]) expect(message(() => validateOutboxTablePrune({ olderThanMs: 1, limit })), String(limit)).toBe(LIMIT_MESSAGE)
  })
})
