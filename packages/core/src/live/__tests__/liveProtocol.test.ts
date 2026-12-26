import { describe, expect, it, vi } from "vitest"
import { ConfigurationError, ValidationError } from "../../domain/errors"
import {
  DEFAULT_LIVE_LIMITS, DEFAULT_LIVE_TIMINGS, LIVE_CLOSE_CODES, LIVE_PROTOCOL, createInMemoryLiveBus, createLiveHub, defineLiveTopic, encodeLiveServerFrame,
  liveId, liveTopicKey, parseLiveClientFrame, publishLiveSignals, type LiveTopic, type LiveTopicDefinition,
} from ".."

const topic = (definition: Partial<LiveTopicDefinition<string>> = {}) => defineLiveTopic({ name: "orders", params: { b: () => true, a: () => true }, authorize: () => true, ...definition })

describe("live topics", () => {
  it("builds one key whatever the order of the parameters, and never the same key for different values", () => {
    const orders = topic()
    expect(liveTopicKey(orders, { b: "2", a: "1" })).toBe("orders?a=1&b=2")
    expect(liveTopicKey(orders, { a: "1", b: "2" })).toBe("orders?a=1&b=2")
    expect(liveTopicKey(orders, { a: "1&b=2", b: "x" })).toBe("orders?a=1%26b%3D2&b=x")
    expect(liveTopicKey(orders, { a: "?é", b: "\n" })).toBe("orders?a=%3F%C3%A9&b=%0A")
    expect(liveTopicKey(topic({ params: {} }), {})).toBe("orders")
  })

  it.each([
    ["a missing parameter", { a: "1" }], ["an extra one", { a: "1", b: "2", c: "3" }], ["another name", { a: "1", c: "2" }], ["an empty value", { a: "", b: "2" }],
    ["a number", { a: 1, b: "2" }], ["a long value", { a: "x".repeat(257), b: "2" }], ["a lone surrogate", { a: "\ud800", b: "2" }],
    ["null", null], ["a list", ["1", "2"]], ["an inherited value", Object.assign(Object.create({ a: "1" }) as object, { b: "2", c: "3" })], ["a key that is too long", { a: "é".repeat(256), b: "2" }],
  ])("refuses %s", (_name, params) => {
    expect(() => liveTopicKey(topic(), params as never)).toThrow(ValidationError)
  })

  it("refuses a value its check does not accept with exactly true, and one whose check throws", () => {
    for (const check of [() => false, () => "yes" as never, () => { throw new Error("check") }]) expect(() => liveTopicKey(topic({ params: { a: check } }), { a: "1" })).toThrow(ValidationError)
    expect(liveTopicKey(topic({ params: { a: liveId } }), { a: "x".repeat(128) })).toHaveLength(137)
    expect(liveId("x".repeat(129)) || liveId("") || liveId("a b") || liveId("a\n")).toBe(false)
    expect(liveId("aZ0_.:-")).toBe(true)
    expect(liveTopicKey(topic(), { a: "x".repeat(256), b: "2" })).toHaveLength(269)
  })

  it.each([
    [{ name: "Orders" }], [{ name: "" }], [{ name: "orders?" }], [{ name: "a..b" }], [{ name: "a".repeat(65) }], [{ name: 4 as never }], [{ authorize: undefined as never }],
    [{ params: undefined as never }], [{ params: "id" as never }], [{ params: { "a-b": () => true } }], [{ params: { a: "x" as never } }],
  ])("refuses the definition %o", (definition) => { expect(() => topic(definition)).toThrow(ConfigurationError) })

  it("accepts only the object it made", () => {
    const orders = topic()
    const bus = createInMemoryLiveBus()
    expect(Object.isFrozen(orders) && Object.isFrozen(orders.params)).toBe(true)
    expect(topic({ name: "a1.b-c_d" }).name).toBe("a1.b-c_d")
    expect(topic({ name: "a".repeat(64) }).name).toHaveLength(64)
    expect(() => liveTopicKey({ ...orders } as LiveTopic, { a: "1", b: "2" })).toThrow(ConfigurationError)
    expect(() => createLiveHub({ bus, topics: [{ ...orders } as LiveTopic] })).toThrow("defineLiveTopic")
    expect(() => createLiveHub({ bus, topics: [orders, topic()] })).toThrow("two topics")
    expect(() => createLiveHub({ topics: [] } as never)).toThrow("no bus")
    expect(() => createLiveHub(undefined as never)).toThrow("no bus")
    expect(() => createLiveHub({ bus: {} as never, topics: [] })).toThrow("no bus")
  })
})

describe("live settings", () => {
  const hub = (settings: object) => createLiveHub({ bus: createInMemoryLiveBus(), topics: [], ...settings })
  it("has the documented defaults", () => {
    expect(hub({}).limits).toEqual({ maxConnections: 10_000, maxConnectionsPerPrincipal: 20, maxSubscriptionsPerConnection: 100, maxInboundBytes: 4_096, maxInboundMessagesPer10s: 200, idleMs: 90_000, maxOutboundBytes: 262_144, maxHeldSignals: 256 })
    expect(hub({}).timings).toEqual({ recheckMs: 60_000, checkTimeoutMs: 10_000, checkConcurrency: 16, coalesceMs: 50 })
    expect(Object.isFrozen(DEFAULT_LIVE_LIMITS) && Object.isFrozen(DEFAULT_LIVE_TIMINGS) && Object.isFrozen(hub({}).limits)).toBe(true)
    expect(hub({ limits: { maxConnections: 5, idleMs: undefined } }).limits).toMatchObject({ maxConnections: 5, idleMs: 90_000 })
  })
  const bounds = {
    maxConnections: [1, 1_000_000], maxConnectionsPerPrincipal: [1, 1_000_000], maxSubscriptionsPerConnection: [1, 10_000], maxInboundBytes: [256, 1_048_576], maxInboundMessagesPer10s: [1, 100_000],
    idleMs: [1_000, 86_400_000], maxOutboundBytes: [1_024, 67_108_864], maxHeldSignals: [1, 10_000], recheckMs: [1_000, 86_400_000], checkTimeoutMs: [10, 600_000], checkConcurrency: [1, 1_000], coalesceMs: [0, 10_000],
  } as const
  it.each(Object.entries(bounds))("bounds %s", (name, [min, max]) => {
    const group = name in DEFAULT_LIVE_LIMITS ? "limits" : "timings"
    for (const value of [min, max]) expect(hub({ [group]: { [name]: value } })[group]).toMatchObject({ [name]: value })
    for (const value of [min - 1, max + 1, min + 0.5, NaN, Infinity, "5", null]) expect(() => hub({ [group]: { [name]: value } })).toThrow(`${name} must be`)
  })
  it("refuses a name that is not a setting", () => {
    expect(() => hub({ limits: { connection: 5 } })).toThrow('unknown setting "connection"')
    expect(() => hub({ limits: { recheckMs: 5_000 } })).toThrow("unknown setting")
    expect(() => hub({ timings: { toString: 5_000 } })).toThrow("unknown setting")
  })
})

describe("live protocol", () => {
  it("has a versioned name and the documented close codes", () => {
    expect(LIVE_PROTOCOL).toBe("xonava.live.v1")
    expect(LIVE_CLOSE_CODES).toEqual({ shutdown: 1001, protocolError: 4400, accessEnded: 4401, idle: 4408, messageTooLarge: 4413, rateExceeded: 4429, slowClient: 4430, checkFailed: 4503 })
  })

  it("reads exactly its own messages", () => {
    expect(parseLiveClientFrame('{"type":"ping"}')).toEqual({ type: "ping" })
    expect(parseLiveClientFrame('{"sub":"a","type":"unsubscribe"}')).toEqual({ type: "unsubscribe", sub: "a" })
    expect(parseLiveClientFrame('{"type":"subscribe","sub":"aZ0_.:-","topic":"t","params":{"id":"1"}}')).toEqual({ type: "subscribe", sub: "aZ0_.:-", topic: "t", params: { id: "1" } })
    expect(parseLiveClientFrame(JSON.stringify({ type: "unsubscribe", sub: "a".repeat(64) }))).toBeDefined()
    expect(encodeLiveServerFrame({ type: "ended", sub: "a" })).toBe('{"type":"ended","sub":"a"}')
  })

  it.each([
    "", "{", "null", "4", '"ping"', "[]", "{}", '{"type":4}', '{"type":"toString"}', '{"type":"publish"}', '{"type":"ping","x":1}', '{"type":"unsubscribe"}', '{"type":"unsubscribe","sub":4}', '{"type":"unsubscribe","sub":""}',
    '{"type":"unsubscribe","sub":"a b"}', '{"type":"unsubscribe","sub":"a","topic":"t"}', '{"type":"unsubscribe","topic":"a"}', JSON.stringify({ type: "unsubscribe", sub: "a".repeat(65) }),
    '{"type":"subscribe","sub":"a","topic":"t"}', '{"type":"subscribe","sub":"a","topic":4,"params":{}}', '{"type":"subscribe","sub":"a","topic":"t","params":[]}', '{"type":"subscribe","sub":"a","topic":"t","params":null}',
    '{"type":"subscribe","sub":"a","topic":"t","params":"x"}', '{"type":"subscribe","sub":"a","topic":"t","params":{},"token":"x"}',
  ])("refuses %s", (text) => { expect(parseLiveClientFrame(text)).toBeUndefined() })
})

describe("publishLiveSignals", () => {
  const message = { topic: "orders", kind: "changed" }
  it("publishes", async () => {
    const publish = vi.fn(async () => undefined); const emit = vi.fn()
    await publishLiveSignals({ publish }, "s1", [message], { telemetry: { emit } })
    expect(publish).toHaveBeenCalledWith("s1", [message])
    expect(emit).not.toHaveBeenCalled()
  })
  it("reports a bus that rejects, throws or refuses the message, and never fails", async () => {
    const emit = vi.fn(); const clock = { now: () => new Date(5) }
    await publishLiveSignals({ publish: () => Promise.reject(new Error("private")) }, "s1", [message], { telemetry: { emit }, clock })
    await publishLiveSignals({ publish: () => { throw new Error("private") } }, "s1", [message])
    await publishLiveSignals(createInMemoryLiveBus(), "s1", [{ topic: "t", kind: "xonava.live.gap" }], { telemetry: { emit }, clock })
    expect(emit.mock.calls.map(([event]) => event as unknown)).toEqual([
      { name: "live.publish.failed", severity: "warn", timestamp: new Date(5), attributes: { errorCode: "UNKNOWN" } },
      { name: "live.publish.failed", severity: "warn", timestamp: new Date(5), attributes: { errorCode: "VALIDATION_ERROR" } },
    ])
  })
  it("stops waiting for a bus that does not answer", async () => {
    vi.useFakeTimers()
    try {
      const emit = vi.fn()
      const done = publishLiveSignals({ publish: () => new Promise(() => undefined) }, "s1", [message], { telemetry: { emit } })
      await vi.advanceTimersByTimeAsync(5_000)
      await done
      expect(emit.mock.calls[0]![0]).toMatchObject({ attributes: { errorCode: "TIMEOUT" } })
    } finally { vi.useRealTimers() }
  })
})
