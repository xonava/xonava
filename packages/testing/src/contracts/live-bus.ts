import { describe, expect, it } from "vitest"
import { CancelledError, TimeoutError, ValidationError } from "@xonava/core/domain"
import { MAX_LIVE_BATCH_MESSAGES, MAX_LIVE_ID_LENGTH, MAX_LIVE_TOPIC_LENGTH, readLiveControl, revokeLiveConnections, type LiveBus, type LiveMessage } from "@xonava/core/live"

export interface LiveBusHarness {
  /** Two buses over the same transport, as two processes have them. For a bus of one process, the same object twice. */
  readonly first: LiveBus
  readonly second: LiveBus
  /** Breaks the subscription of `second` as a lost connection does. Omit it for a bus that cannot lose messages. */
  readonly loseSubscription?: () => Promise<void> | void
  /** How long a message may take. Default 5000. */
  readonly deliveryMs?: number
  readonly close?: () => Promise<void> | void
}

interface Received { readonly scopeId: string; readonly message: LiveMessage }

/** The behaviour of `LiveBus` in docs/spec/live.md, for any implementation. */
export function runLiveBusContractTests(label: string, create: () => Promise<LiveBusHarness> | LiveBusHarness): void {
  describe(`${label}: live bus contract`, () => {
    const using = (run: (harness: LiveBusHarness, tools: { listen(bus: LiveBus): Promise<{ received: Received[]; stop: () => Promise<void> }>; arrived(received: readonly Received[], count: number): Promise<void>; quiet(): Promise<void> }) => Promise<void>) => async () => {
      const harness = await create()
      const stops: (() => Promise<void>)[] = []
      const until = async (condition: () => boolean, what: string): Promise<void> => {
        const end = Date.now() + (harness.deliveryMs ?? 5_000)
        while (!condition()) {
          if (Date.now() > end) throw new Error(`the bus did not deliver in time: ${what}`)
          await new Promise((resolve) => setTimeout(resolve, 5))
        }
      }
      try {
        await run(harness, {
          async listen(bus) {
            const received: Received[] = []
            const stop = await bus.subscribe((scopeId, messages) => { for (const message of messages) received.push({ scopeId, message }) })
            stops.push(stop)
            return { received, stop }
          },
          arrived: (received, count) => until(() => received.length >= count, `${received.length} of ${count} messages`),
          // Something published afterwards has arrived, so what was published before would have arrived too.
          async quiet() {
            const markers: string[] = []
            const stop = await harness.second.subscribe((scopeId) => { if (scopeId === "contract-marker") markers.push(scopeId) })
            await harness.first.publish("contract-marker", [{ topic: "marker", kind: "marker" }])
            await until(() => markers.length > 0, "the marker")
            await stop()
          },
        })
      } finally {
        for (const stop of stops) await stop()
        await harness.close?.()
      }
    }
    const of = (received: readonly Received[], scopeId: string): readonly LiveMessage[] => received.filter((item) => item.scopeId === scopeId).map(({ message }) => message)
    const refusal = async (work: Promise<unknown>): Promise<unknown> => work.then(() => undefined, (error: unknown) => error)

    it("delivers to every listener of every process, once, with the scope it was published in", using(async ({ first, second }, { listen, arrived, quiet }) => {
      const listeners = [await listen(first), await listen(second), await listen(second)]
      await first.publish("s1", [{ topic: "orders?id=1", kind: "changed", id: "1" }, { topic: "orders?id=2", kind: "gone" }])
      await second.publish("s2", [{ topic: "orders?id=1", kind: "changed" }])
      for (const { received } of listeners) await arrived(received, 3)
      await quiet()
      for (const { received } of listeners) {
        expect(of(received, "s1")).toEqual([{ topic: "orders?id=1", kind: "changed", id: "1" }, { topic: "orders?id=2", kind: "gone" }])
        expect(of(received, "s2")).toEqual([{ topic: "orders?id=1", kind: "changed" }])
      }
    }))

    it("carries text of any language and of the greatest length unchanged, and a full batch", using(async ({ first, second }, { listen, arrived }) => {
      const { received } = await listen(second)
      const scopeId = "ä'\"\\;-- $1 漢🙂"
      const batch: LiveMessage[] = [
        { topic: "漢".repeat(MAX_LIVE_TOPIC_LENGTH), kind: "'; DROP TABLE x; --", id: "\"\\🙂" }, { topic: "t", kind: "k", id: "é".repeat(MAX_LIVE_ID_LENGTH) },
        ...Array.from({ length: MAX_LIVE_BATCH_MESSAGES - 2 }, (_, index) => ({ topic: `orders?id=${index}`, kind: "changed", id: String(index) })),
      ]
      await first.publish(scopeId, batch)
      await arrived(received, batch.length)
      expect(received.every((item) => item.scopeId === scopeId)).toBe(true)
      const sorted = (messages: readonly LiveMessage[]): string[] => messages.map((message) => JSON.stringify([message.topic, message.kind, message.id])).sort()
      expect(sorted(received.map(({ message }) => message))).toEqual(sorted(batch))
    }))

    it("accepts an empty batch and delivers nothing for it", using(async ({ first, second }, { listen, quiet }) => {
      const { received } = await listen(second)
      await first.publish("s1", [])
      await quiet()
      expect(of(received, "s1")).toEqual([])
    }))

    it("sends what was given at the call, not what the caller changes afterwards", using(async ({ first, second }, { listen, arrived }) => {
      const { received } = await listen(second)
      const message = { topic: "orders", kind: "changed" }
      const published = first.publish("s1", [message])
      message.kind = "other"
      await published
      await arrived(received, 1)
      expect(received[0]!.message.kind).toBe("changed")
    }))

    it("delivers nothing to a listener that has stopped, and stopping twice is harmless", using(async ({ first, second }, { listen, arrived, quiet }) => {
      const stopped = await listen(second)
      const staying = await listen(second)
      await stopped.stop(); await stopped.stop()
      await first.publish("s1", [{ topic: "orders", kind: "changed" }])
      await arrived(staying.received, 1); await quiet()
      expect(of(stopped.received, "s1")).toEqual([])
    }))

    it("keeps a listener that throws from the publisher and from the other listeners", using(async ({ first, second }, { listen, arrived }) => {
      const stop = await second.subscribe(() => { throw new Error("listener") })
      const { received } = await listen(second)
      await first.publish("s1", [{ topic: "orders", kind: "changed" }]); await first.publish("s1", [{ topic: "orders", kind: "changed" }])
      await arrived(received, 2)
      await stop()
    }))

    it("refuses a message that is malformed, carries data or uses a reserved kind, and sends none of its batch", using(async ({ first, second }, { listen, quiet }) => {
      const { received } = await listen(second)
      const good = { topic: "orders", kind: "changed" }
      for (const bad of [{ topic: "", kind: "k" }, { topic: "t", kind: "" }, { topic: "t", kind: "k", id: "" }, { topic: "t", kind: "k", row: "x" }, { topic: "everyone", kind: "xonava.live.revoke" }, { topic: "gap", kind: "xonava.live.gap" }]) {
        expect(await refusal(first.publish("s1", [good, bad as LiveMessage]))).toBeInstanceOf(ValidationError)
      }
      for (const scopeId of ["", "*"]) expect(await refusal(first.publish(scopeId, [good]))).toBeInstanceOf(ValidationError)
      await quiet()
      expect(received.filter(({ scopeId }) => scopeId !== "contract-marker")).toEqual([])
    }))

    it("carries a revocation of the framework to every process, and never a copy of one", using(async ({ first, second }, { listen, arrived }) => {
      const here = await listen(first); const there = await listen(second)
      const target = { scopeId: "s1", principalId: "u1" }
      await revokeLiveConnections(first, target)
      for (const { received } of [here, there]) {
        await arrived(received, 1)
        expect(readLiveControl(received[0]!.scopeId, received[0]!.message)).toEqual({ kind: "revoke", target })
      }
      expect(await refusal(second.publish("s1", [{ ...there.received[0]!.message }]))).toBeInstanceOf(ValidationError)
    }))

    it("does not send for a caller that has given up", using(async ({ first, second }, { listen, quiet }) => {
      const { received } = await listen(second)
      const message = { topic: "orders", kind: "changed" }
      expect(await refusal(first.publish("s1", [message], { signal: AbortSignal.abort() }))).toBeInstanceOf(CancelledError)
      expect(await refusal(first.publish("s1", [message], { deadline: { expiresAt: new Date(Date.now() - 1_000) } }))).toBeInstanceOf(TimeoutError)
      await quiet()
      expect(of(received, "s1")).toEqual([])
    }))

    it("listens again after it lost its subscription, and tells its listeners that messages may be missing", using(async (harness, { listen, arrived }) => {
      if (!harness.loseSubscription) return
      const { received } = await listen(harness.second)
      await harness.loseSubscription()
      await arrived(received, 1)
      expect(readLiveControl(received[0]!.scopeId, received[0]!.message)).toEqual({ kind: "gap" })
      await harness.first.publish("s1", [{ topic: "orders", kind: "changed" }])
      await arrived(received, 2)
      expect(received[1]).toEqual({ scopeId: "s1", message: { topic: "orders", kind: "changed" } })
    }))
  })
}
