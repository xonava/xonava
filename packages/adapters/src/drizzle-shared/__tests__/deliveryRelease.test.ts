import { describe, expect, it } from "vitest"
import { FencedInboxStore, FencedOutboxStore } from "../fencedDeliveryStateMachine"
import { createFencingToken } from "@xonava/core/domain"

const NOW = new Date("2026-01-10T00:00:00.000Z")

/** One record behind the transition seam the shipped backends implement. */
function backend(record: Record<string, unknown>) {
  const world = {
    record,
    transactional: true,
    read: async () => world.record,
    transact: async (_key: unknown, transition: (current: unknown, now: Date) => { record: Record<string, unknown>; result: unknown }) => {
      const next = transition(world.record, NOW)
      world.record = next.record
      return next.result
    },
  }
  return world
}

const claim = { owner: "worker", token: "token-1", claimedAt: NOW.toISOString(), leaseExpiresAt: new Date(NOW.getTime() + 1_000).toISOString() }
const claimed = { state: "claimed", attempt: 2, scopeId: "system", consumerKey: "c", messageId: "m", envelope: { messageId: "m" }, claim, history: [] }

describe("fenced delivery store release", () => {
  it("writes the released record through one transition, for inbox and outbox", async () => {
    const stores = [
      { resource: "inbox:system:c:m", make: (b: never) => new FencedInboxStore(b) },
      { resource: "outbox:system:m", make: (b: never) => new FencedOutboxStore(b) },
    ]
    for (const { resource, make } of stores) {
      const world = backend({ ...claimed })
      const fence = createFencingToken(resource, "worker", "token-1")
      const released = await make(world as never).release({} as never, fence)
      expect(released).toBe(world.record)
      expect(released).toMatchObject({ state: "retry_scheduled", attempt: 1, claim: null })
      await expect(make(world as never).release({} as never, fence)).rejects.toMatchObject({ code: "STALE_CLAIM" })
    }
  })
})
