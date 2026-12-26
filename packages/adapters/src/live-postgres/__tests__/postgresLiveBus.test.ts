import { EventEmitter } from "node:events"
import { describe, expect, it, vi } from "vitest"
import { readLiveControl, type LiveMessage } from "@xonava/core/live"
import type { NumberSettingRule } from "@xonava/core/domain"
import { POSTGRES_LIVE_BUS_RULES, createPostgresLiveBus, type LivePgListenClient, type PostgresLiveBusOptions } from ".."

const settle = async (): Promise<void> => { for (let index = 0; index < 60; index++) await Promise.resolve() }

class Clock {
  time = 0
  private next = 1
  readonly timers = new Map<number, { at: number; callback: () => void }>()
  now(): Date { return new Date(this.time) }
  setTimeout(callback: () => void, ms: number): unknown { const id = this.next++; this.timers.set(id, { at: this.time + ms, callback }); return id }
  clearTimeout(handle: unknown): void { this.timers.delete(handle as number) }
  async advance(ms: number): Promise<void> {
    const end = this.time + ms
    for (;;) {
      const due = [...this.timers].filter(([, timer]) => timer.at <= end).sort((a, b) => a[1].at - b[1].at)[0]
      if (!due) break
      this.timers.delete(due[0]); this.time = due[1].at; due[1].callback(); await settle()
    }
    this.time = end
  }
}

class Client extends EventEmitter {
  readonly queries: string[] = []
  ends = 0
  answer: (text: string) => Promise<unknown> = async () => undefined
  query(text: string): Promise<unknown> { this.queries.push(text); return this.answer(text) }
  async end(): Promise<void> { this.ends++; this.emit("end") }
}

function world(options: Partial<PostgresLiveBusOptions> = {}) {
  const clock = new Clock()
  const clients: Client[] = []
  const events: [string, string, unknown][] = []
  const publisher = { query: vi.fn(async () => undefined) }
  const connect = vi.fn(async () => { const client = new Client(); clients.push(client); return client as unknown as LivePgListenClient })
  const bus = createPostgresLiveBus({ publisher, connect, clock, random: () => 1, telemetry: { emit: ({ name, severity, attributes }) => { events.push([name, severity, attributes.errorCode]) } }, ...options })
  const received: [string, readonly LiveMessage[]][] = []
  const listen = () => bus.subscribe((scopeId, messages) => { received.push([scopeId, messages]) })
  const payload = JSON.stringify({ v: 1, s: "s1", m: [["orders", "changed"]] })
  return { clock, clients, events, publisher, connect, bus, received, listen, payload }
}

describe("PostgreSQL live bus", () => {
  it.each(["", "Live", "a-b", "a b", '"x"', "1a", "a".repeat(64), 4 as never])("refuses the channel %j", (channel) => { expect(() => world({ channel })).toThrow("channel must be") })
  it.each([999, 3_600_001, 1_500.5, NaN])("refuses heartbeatMs %d", (heartbeatMs) => { expect(() => world({ heartbeatMs })).toThrow("heartbeatMs must be") })
  it("accepts the limits", () => { for (const options of [{ channel: "a".repeat(63) }, { channel: "_a1" }, { heartbeatMs: 1_000 }, { heartbeatMs: 3_600_000 }]) expect(() => world(options)).not.toThrow() })

  it("sends parts below the payload limit in one query, and none for an empty batch", async () => {
    const { bus, publisher } = world()
    await bus.publish("s1", [])
    expect(publisher.query).not.toHaveBeenCalled()
    await bus.publish("s1", Array.from({ length: 1_000 }, (_, index) => ({ topic: `orders?id=${index}`, kind: "changed" })))
    const [text, [channel, parts]] = publisher.query.mock.calls[0] as unknown as [string, [string, string[]]]
    expect(text).toBe("SELECT pg_notify($1, payload) FROM unnest($2::text[]) AS payload")
    expect(channel).toBe("xonava_live")
    expect(parts.length).toBeGreaterThan(3)
    expect(Math.max(...parts.map((part) => Buffer.byteLength(part)))).toBeLessThan(8_000)
    expect(publisher.query).toHaveBeenCalledTimes(1)
  })

  it("opens one connection for all listeners, hears only its channel, and ends it after the last", async () => {
    const { connect, clients, received, listen, payload, clock, events } = world()
    const stops = await Promise.all([listen(), listen()])
    expect(connect).toHaveBeenCalledTimes(1); expect(clients[0]!.queries).toEqual(['LISTEN "xonava_live"'])
    clients[0]!.emit("notification", { channel: "other", payload }); clients[0]!.emit("notification", { channel: "xonava_live" })
    expect(received).toEqual([]); expect(events).toEqual([])
    clients[0]!.emit("notification", { channel: "xonava_live", payload }); expect(received).toHaveLength(2)
    clients[0]!.emit("notification", { channel: "xonava_live", payload: "junk" }); expect(events).toEqual([["live.bus.message_dropped", "warn", undefined]])
    await stops[0]!(); expect(clients[0]!.ends).toBe(0)
    await stops[1]!(); await stops[1]!()
    expect(clients[0]!.ends).toBe(1); expect(clock.timers.size).toBe(0); expect(events).toHaveLength(1)
    clients[0]!.emit("notification", { channel: "xonava_live", payload }); expect(received).toHaveLength(2)
    await listen(); expect(connect).toHaveBeenCalledTimes(2)
  })

  it("refuses the first listener when it cannot listen, leaves nothing, and tries again for the next", async () => {
    const { connect, clients, listen, clock } = world()
    connect.mockRejectedValueOnce(new Error("down"))
    await expect(listen()).rejects.toMatchObject({ code: "UNAVAILABLE" })
    const failing = new Client(); failing.answer = () => Promise.reject(new Error("refused"))
    connect.mockResolvedValueOnce(failing as unknown as LivePgListenClient)
    await expect(listen()).rejects.toMatchObject({ code: "UNAVAILABLE" }); expect(failing.ends).toBe(1)
    const ending = new Client(); ending.answer = async () => { ending.emit("error", new Error("reset")) }
    connect.mockResolvedValueOnce(ending as unknown as LivePgListenClient)
    await expect(listen()).rejects.toMatchObject({ code: "UNAVAILABLE" })
    expect(clock.timers.size).toBe(0)
    await listen(); expect(clients).toHaveLength(1)
  })

  it("gives up a connection that does not open in time, and ends it if it opens later", async () => {
    const { connect, listen, clock } = world()
    let open!: (client: LivePgListenClient) => void
    connect.mockReturnValueOnce(new Promise((resolve) => { open = resolve }))
    const refused = expect(listen()).rejects.toMatchObject({ code: "UNAVAILABLE", details: { code: "TIMEOUT" } })
    await settle(); await clock.advance(10_000); await refused
    const late = new Client(); open(late as unknown as LivePgListenClient); await settle()
    expect(late.ends).toBe(1); expect(late.queries).toEqual([])
  })

  it.each(["error", "end"])("replaces a connection lost by %s, with a growing wait, and then reports a gap", async (how) => {
    const { connect, clients, listen, clock, received, events } = world()
    await listen()
    connect.mockRejectedValueOnce(new Error("down")).mockRejectedValueOnce(new Error("down"))
    clients[0]!.emit(how, new Error("reset")); clients[0]!.emit("error", new Error("again")); clients[0]!.emit("end")
    await settle(); expect(clients[0]!.ends).toBe(1)
    await listen(); expect(connect).toHaveBeenCalledTimes(1)
    await clock.advance(249); expect(connect).toHaveBeenCalledTimes(1)
    await clock.advance(1); expect(connect).toHaveBeenCalledTimes(2)
    await clock.advance(499); expect(connect).toHaveBeenCalledTimes(2)
    await clock.advance(1); expect(connect).toHaveBeenCalledTimes(3)
    await clock.advance(1_000); expect(connect).toHaveBeenCalledTimes(4)
    expect(received).toHaveLength(2)
    expect(readLiveControl(received[0]![0], received[0]![1][0]!)).toEqual({ kind: "gap" })
    expect(events.map(([name]) => name)).toEqual(["live.bus.lost", "live.bus.reconnect_failed", "live.bus.reconnect_failed", "live.bus.recovered"])
    await clock.advance(30_000); expect(clients.at(-1)!.queries).toEqual(['LISTEN "xonava_live"', "SELECT 1"])
  })

  it("waits at most 30 seconds between attempts, and at least half of it", async () => {
    for (const [random, wait] of [[1, 30_000], [0, 15_000]] as const) {
      const { connect, clients, listen, clock } = world({ random: () => random })
      await listen(); connect.mockRejectedValue(new Error("down")); clients[0]!.emit("end")
      await clock.advance(300_000)
      const before = connect.mock.calls.length
      await clock.advance(wait); expect(connect).toHaveBeenCalledTimes(before + 1)
    }
  })

  it.each(Object.entries(POSTGRES_LIVE_BUS_RULES) as [string, NumberSettingRule][])("takes %s inside its range only", (name, { min, max }) => {
    const other = name === "baseDelayMs" ? { maxDelayMs: 3_600_000 } : name === "maxDelayMs" ? { baseDelayMs: 10 } : {}
    for (const value of [min, max]) expect(() => world({ ...other, [name]: value })).not.toThrow()
    for (const value of [min - 1, max + 1, min + 0.5]) expect(() => world({ ...other, [name]: value })).toThrow(`PostgreSQL live bus.${name} must be a whole number from ${min} to ${max}`)
  })

  it("refuses a first wait above the longest", () => {
    expect(() => world({ baseDelayMs: 200, maxDelayMs: 100 })).toThrow("baseDelayMs is 200, more than maxDelayMs 100")
    expect(() => world({ baseDelayMs: 100, maxDelayMs: 100 })).not.toThrow()
  })

  it("uses the given time limit and waits", async () => {
    const { connect, clients, listen, clock } = world({ connectTimeoutMs: 100, baseDelayMs: 20, maxDelayMs: 100 })
    connect.mockReturnValueOnce(new Promise(() => undefined))
    const refused = expect(listen()).rejects.toMatchObject({ code: "UNAVAILABLE" })
    await settle(); await clock.advance(100); await refused
    await listen(); connect.mockRejectedValue(new Error("down")); clients[0]!.emit("end"); await settle()
    const calls = () => connect.mock.calls.length
    const before = calls()
    await clock.advance(19); expect(calls()).toBe(before)
    await clock.advance(1); expect(calls()).toBe(before + 1)
    await clock.advance(40 + 80); expect(calls()).toBe(before + 3)
    await clock.advance(200); expect(calls()).toBe(before + 5)
  })

  it("notices a connection that no longer answers", async () => {
    const { clients, listen, clock, events, connect } = world()
    await listen()
    await clock.advance(30_000); await clock.advance(30_000)
    expect(clients[0]!.queries).toHaveLength(3)
    clients[0]!.answer = () => new Promise(() => undefined)
    await clock.advance(30_000); expect(events).toEqual([])
    await clock.advance(10_000); expect(events).toEqual([["live.bus.lost", "error", "TIMEOUT"]])
    await clock.advance(250); expect(connect).toHaveBeenCalledTimes(2)
  })

  it("stops reconnecting when the last listener leaves, also in the middle of an attempt", async () => {
    const waiting = world(); const stopWaiting = await waiting.listen()
    waiting.clients[0]!.emit("end"); await stopWaiting(); await waiting.clock.advance(60_000)
    expect(waiting.connect).toHaveBeenCalledTimes(1); expect(waiting.clock.timers.size).toBe(0)

    const trying = world(); const stopTrying = await trying.listen()
    let open!: (client: LivePgListenClient) => void
    trying.connect.mockReturnValueOnce(new Promise((resolve) => { open = resolve }))
    trying.clients[0]!.emit("end"); await trying.clock.advance(250); await stopTrying()
    const late = new Client(); open(late as unknown as LivePgListenClient); await settle()
    expect(late.ends).toBe(1); expect(trying.clock.timers.size).toBe(0); expect(trying.received).toEqual([])
    expect(trying.events.map(([name]) => name)).toEqual(["live.bus.lost"])
  })
})
