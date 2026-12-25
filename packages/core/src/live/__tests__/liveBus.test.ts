import { describe, expect, it, vi } from "vitest"
import { CancelledError, ConfigurationError, ValidationError } from "../../domain/errors"
import {
  MAX_LIVE_BATCH_MESSAGES, MAX_LIVE_ID_LENGTH, MAX_LIVE_KIND_LENGTH, MAX_LIVE_SCOPE_ID_LENGTH, MAX_LIVE_TOPIC_LENGTH,
  createInMemoryLiveBus, decodeLiveBatch, encodeLiveBatch, liveGapBatch, readLiveControl, revokeLiveConnections, validateLiveBatch,
  type LiveMessage, type LiveRevocation,
} from ".."

const message = { topic: "orders", kind: "changed", id: "o1" }

async function controlFor(target: LiveRevocation): Promise<LiveMessage> {
  let seen: LiveMessage | undefined
  await revokeLiveConnections({ publish: async (_scope, messages) => { seen = messages[0] } }, target)
  return seen!
}

describe("in-memory live bus", () => {
  it("hands a frozen copy to every listener with its scope", async () => {
    const bus = createInMemoryLiveBus()
    const first = vi.fn(); const second = vi.fn()
    await bus.subscribe(first); await bus.subscribe(second)
    await bus.publish("s1", [message, { topic: "orders", kind: "gone" }])
    expect(first).toHaveBeenCalledWith("s1", [message, { topic: "orders", kind: "gone" }])
    expect(second).toHaveBeenCalledTimes(1)
    const got = first.mock.calls[0]![1] as LiveMessage[]
    expect(got[0]).not.toBe(message)
    expect(Object.isFrozen(got)).toBe(true)
    expect(Object.isFrozen(got[0])).toBe(true)
    expect(Object.keys(got[1]!)).toEqual(["topic", "kind"])
  })

  it("keeps a throwing listener from the publisher and from the others", async () => {
    const bus = createInMemoryLiveBus()
    const other = vi.fn()
    await bus.subscribe(() => { throw new Error("listener") }); await bus.subscribe(other)
    await expect(bus.publish("s1", [message])).resolves.toBeUndefined()
    expect(other).toHaveBeenCalledTimes(1)
  })

  it("counts the same function subscribed twice as two listeners and ends each alone", async () => {
    const bus = createInMemoryLiveBus()
    const listener = vi.fn()
    const stop = await bus.subscribe(listener); await bus.subscribe(listener)
    await bus.publish("s1", [message]); expect(listener).toHaveBeenCalledTimes(2)
    await stop(); await stop()
    await bus.publish("s1", [message]); expect(listener).toHaveBeenCalledTimes(3)
  })

  it("refuses an aborted publish", async () => {
    const bus = createInMemoryLiveBus()
    const listener = vi.fn(); await bus.subscribe(listener)
    await expect(bus.publish("s1", [message], { signal: AbortSignal.abort() })).rejects.toBeInstanceOf(CancelledError)
    await expect(bus.publish("s1", [message], { deadline: { expiresAt: new Date(0) } })).rejects.toThrow("deadline exceeded")
    expect(listener).not.toHaveBeenCalled()
  })
})

describe("live message validation", () => {
  it.each([
    ["null", null], ["a text", "x"], ["no topic", { kind: "k" }], ["blank topic", { topic: " ", kind: "k" }],
    ["long topic", { topic: "t".repeat(MAX_LIVE_TOPIC_LENGTH + 1), kind: "k" }], ["long kind", { topic: "t", kind: "k".repeat(MAX_LIVE_KIND_LENGTH + 1) }],
    ["long id", { topic: "t", kind: "k", id: "i".repeat(MAX_LIVE_ID_LENGTH + 1) }], ["number id", { topic: "t", kind: "k", id: 4 }],
    ["control character", { topic: "t\n", kind: "k" }], ["delete character", { topic: "t\u007f", kind: "k" }],
    ["lone surrogate", { topic: "t\ud800", kind: "k" }], ["data", { topic: "t", kind: "k", row: { name: "x" } }],
    ["reserved kind", { topic: "principal", kind: "xonava.live.revoke", id: "u1" }], ["unknown reserved kind", { topic: "t", kind: "xonava.live.other" }],
  ])("refuses %s", (_name, value) => {
    expect(() => validateLiveBatch("s1", [value as unknown as LiveMessage])).toThrow(ValidationError)
  })

  it("accepts the limits and refuses one more", () => {
    const largest = { topic: "t".repeat(MAX_LIVE_TOPIC_LENGTH), kind: "k".repeat(MAX_LIVE_KIND_LENGTH), id: "i".repeat(MAX_LIVE_ID_LENGTH) }
    expect(validateLiveBatch("s".repeat(MAX_LIVE_SCOPE_ID_LENGTH), [largest])).toEqual([largest])
    expect(validateLiveBatch("s1", Array.from({ length: MAX_LIVE_BATCH_MESSAGES }, () => message))).toHaveLength(MAX_LIVE_BATCH_MESSAGES)
    expect(() => validateLiveBatch("s1", Array.from({ length: MAX_LIVE_BATCH_MESSAGES + 1 }, () => message))).toThrow("smaller batches")
    expect(() => validateLiveBatch("s".repeat(MAX_LIVE_SCOPE_ID_LENGTH + 1), [message])).toThrow("scopeId")
    expect(() => validateLiveBatch("", [message])).toThrow("scopeId")
    expect(() => validateLiveBatch("*", [message])).toThrow("one scope")
    expect(() => validateLiveBatch("*", [])).toThrow("one scope")
    expect(() => validateLiveBatch("s1", "no" as never)).toThrow("array")
    expect(validateLiveBatch("s1", [{ topic: "t", kind: "xonava.liveness" }])).toHaveLength(1)
  })
})

describe("live control messages", () => {
  const targets: LiveRevocation[] = [{ scopeId: "s1", principalId: "u1" }, { scopeId: "s1", sessionId: "login-1" }, { scopeId: "s1", everyone: true }]

  it.each(targets)("carries %o to the listeners of the bus", async (target) => {
    const bus = createInMemoryLiveBus()
    const listener = vi.fn(); await bus.subscribe(listener)
    await revokeLiveConnections(bus, target)
    const [scopeId, [got]] = listener.mock.calls[0]! as [string, LiveMessage[]]
    expect(readLiveControl(scopeId, got!)).toEqual({ kind: "revoke", target })
  })

  it("cannot be forged by a copy, a cast or a JSON round trip", async () => {
    const real = await controlFor({ scopeId: "s1", principalId: "u1" })
    const bus = createInMemoryLiveBus()
    for (const forged of [{ ...real }, structuredClone(real), JSON.parse(JSON.stringify(real)) as LiveMessage, Object.assign(Object.create(real) as LiveMessage, {})]) {
      await expect(bus.publish("s1", [forged])).rejects.toBeInstanceOf(ValidationError)
      expect(readLiveControl("s1", forged)).toBeUndefined()
      expect(() => encodeLiveBatch("s1", [forged], 7999)).toThrow(ValidationError)
    }
    expect(Object.isFrozen(real)).toBe(true)
  })

  it.each([
    ["no target", undefined], ["nothing named", { scopeId: "s1" }], ["an undefined principal", { scopeId: "s1", principalId: undefined }],
    ["two targets", { scopeId: "s1", principalId: "u1", sessionId: "x" }], ["everyone false", { scopeId: "s1", everyone: false }],
    ["everyone and one", { scopeId: "s1", principalId: "u1", everyone: true }],
  ])("refuses a revocation with %s", async (_name, target) => {
    const publish = vi.fn()
    await expect(revokeLiveConnections({ publish }, target as never)).rejects.toBeInstanceOf(ConfigurationError)
    expect(publish).not.toHaveBeenCalled()
  })

  it.each([{ principalId: "u1" }, { scopeId: "s1", principalId: "" }, { scopeId: "s1", sessionId: "\n" }])("refuses a revocation with a malformed id: %o", async (target) => {
    await expect(revokeLiveConnections({ publish: vi.fn() }, target as never)).rejects.toBeInstanceOf(ValidationError)
  })

  it("reports a failing bus to the caller of a revocation", async () => {
    await expect(revokeLiveConnections({ publish: () => Promise.reject(new Error("down")) }, targets[0]!)).rejects.toThrow("down")
  })

  it("keeps a gap for the listeners of one process", () => {
    const gap = liveGapBatch()
    expect(readLiveControl(gap.scopeId, gap.messages[0]!)).toEqual({ kind: "gap" })
    expect(validateLiveBatch(gap.scopeId, gap.messages)).toEqual(gap.messages)
    expect(() => validateLiveBatch(gap.scopeId, [...gap.messages, message])).toThrow("one scope")
    expect(() => encodeLiveBatch(gap.scopeId, gap.messages, 7999)).toThrow("not sent")
  })
})

describe("live batch text form", () => {
  const bytes = (text: string): number => new TextEncoder().encode(text).length

  it("round trips, control messages included", async () => {
    const batch = [message, { topic: "t é \"quoted\"", kind: "k" }, await controlFor({ scopeId: "s1", sessionId: "login-1" })]
    const parts = encodeLiveBatch("s1", batch, 7999)
    expect(parts).toHaveLength(1)
    const decoded = decodeLiveBatch(parts[0]!)!
    expect(decoded).toEqual({ scopeId: "s1", messages: batch })
    expect(readLiveControl("s1", decoded.messages[2]!)).toEqual({ kind: "revoke", target: { scopeId: "s1", sessionId: "login-1" } })
    for (const target of targets()) expect(readLiveControl("s1", decodeLiveBatch(encodeLiveBatch("s1", [await controlFor(target)], 7999)[0]!)!.messages[0]!)).toEqual({ kind: "revoke", target })
  })

  function targets(): LiveRevocation[] { return [{ scopeId: "s1", principalId: "u1" }, { scopeId: "s1", everyone: true }] }

  it("splits by encoded bytes without losing or reordering a message", () => {
    const batch = Array.from({ length: 300 }, (_, index) => ({ topic: `é${"x".repeat(index % 90)}`, kind: "changed", id: String(index) }))
    const parts = encodeLiveBatch("s1", batch, 1000)
    expect(parts.length).toBeGreaterThan(10)
    for (const part of parts) expect(bytes(part)).toBeLessThanOrEqual(1000)
    expect(parts.flatMap((part) => decodeLiveBatch(part)!.messages)).toEqual(batch)
  })

  it("fills a part to the limit exactly", () => {
    const whole = bytes(encodeLiveBatch("s1", [message, message], 7999)[0]!)
    // One byte is counted for a separator the last message does not write.
    expect(encodeLiveBatch("s1", [message, message], whole + 1)).toHaveLength(1)
    expect(encodeLiveBatch("s1", [message, message], whole)).toHaveLength(2)
    expect(encodeLiveBatch("s1", [], 7999)).toEqual([])
  })

  it("fits the largest possible message in one PostgreSQL notification and refuses one that cannot fit", () => {
    const largest = { topic: "漢".repeat(MAX_LIVE_TOPIC_LENGTH), kind: "漢".repeat(MAX_LIVE_KIND_LENGTH), id: "漢".repeat(MAX_LIVE_ID_LENGTH) }
    expect(encodeLiveBatch("漢".repeat(MAX_LIVE_SCOPE_ID_LENGTH), [largest], 7999)).toHaveLength(1)
    expect(() => encodeLiveBatch("s1", [largest], 1000)).toThrow("1000 bytes")
  })

  it.each([
    "", "null", "4", "{}", "[]", '{"v":2,"s":"s1","m":[["t","k"]]}', '{"v":1,"s":4,"m":[["t","k"]]}', '{"v":1,"s":"s1","m":[]}', '{"v":1,"s":"s1","m":4}',
    '{"v":1,"s":"s1","m":[["t"]]}', '{"v":1,"s":"s1","m":[["t","k","i","x"]]}', '{"v":1,"s":"s1","m":["tk"]}', '{"v":1,"s":"s1","m":[["t","k",null]]}',
    '{"v":1,"s":"s1","m":[["t","xonava.live.gap"]]}', '{"v":1,"s":"s1","m":[["other","xonava.live.revoke","u1"]]}',
    '{"v":1,"s":"s1","m":[["principal","xonava.live.revoke"]]}', '{"v":1,"s":"s1","m":[["everyone","xonava.live.revoke","u1"]]}', '{"v":1,"s":"*","m":[["everyone","xonava.live.revoke"]]}',
  ])("drops the malformed text %s", (text) => {
    expect(decodeLiveBatch(text)).toBeUndefined()
  })
})
