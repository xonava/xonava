import { afterEach, describe, expect, it, vi } from "vitest"
import { ConfigurationError } from "../../domain/errors"
import { ManualClock, settle } from "../../live/__tests__/support"
import { createLiveClient, LIVE_CLOSE_CODES, LIVE_ENTITY_LIST_TOPIC, LIVE_ENTITY_RECORD_TOPIC, LIVE_PROTOCOL, type LiveChange, type LiveClientOptions, type LiveClientSocket, type LiveSubscribeOptions, type LiveSubscriptionEnd } from ".."

class Socket implements LiveClientSocket {
  static all: Socket[] = []
  onmessage: ((event: never) => void) | null = null
  onclose: ((event: never) => void) | null = null
  onerror: ((event: never) => void) | null = null
  readonly sent: Record<string, unknown>[] = []
  closes = 0
  broken = false
  constructor(readonly url: string, readonly protocol: string) { Socket.all.push(this) }
  send(text: string): void { if (this.broken) throw new Error("closing"); this.sent.push(JSON.parse(text) as Record<string, unknown>) }
  close(): void { this.closes++ }
  frame(frame: unknown): void { this.onmessage?.({ data: typeof frame === "string" ? frame : JSON.stringify(frame) } as never) }
  end(code = 1006): void { this.onclose?.({ code } as never) }
  ready(idleMs = 90_000): this { this.frame({ type: "ready", idleMs }); return this }
  subs(): string[] { return this.sent.filter(({ type }) => type === "subscribe").map(({ sub }) => sub as string) }
  confirm(...subs: string[]): this { for (const sub of subs.length > 0 ? subs : this.subs()) this.frame({ type: "subscribed", sub }); return this }
}
const latest = () => Socket.all.at(-1)!
afterEach(() => { Socket.all = [] })

function world(options: Partial<LiveClientOptions> = {}) {
  const clock = new ManualClock(); const stops: string[] = []; const errors: unknown[] = []
  const client = createLiveClient({ url: "wss://api.example.com/live", WebSocket: Socket, clock, random: () => 0.5, onStop: (reason) => { stops.push(reason) }, onError: (error) => { errors.push(error) }, ...options })
  const watch = (topic = "orders", params: Record<string, string> = {}, more: LiveSubscribeOptions = {}) => {
    const changes: LiveChange[] = []; const ends: LiveSubscriptionEnd[] = []
    const stop = client.subscribe(topic, params, (change) => { changes.push(change) }, { onEnd: (end) => { ends.push(end) }, ...more })
    return { changes, ends, stop }
  }
  return { clock, client, watch, stops, errors }
}

describe("subscribing", () => {
  it("connects with the protocol, waits for ready, and reports once it is confirmed", async () => {
    const { client, watch, clock } = world()
    expect(client.state).toBe("idle"); expect(Socket.all).toHaveLength(0)
    const { changes } = watch("orders", { b: "2", a: "1" })
    expect(client.state).toBe("connecting"); expect(Socket.all).toHaveLength(1)
    expect(latest()).toMatchObject({ url: "wss://api.example.com/live", protocol: LIVE_PROTOCOL, sent: [] })
    latest().ready()
    expect(client.state).toBe("open")
    expect(latest().sent).toEqual([{ type: "subscribe", sub: "s0", topic: "orders", params: { b: "2", a: "1" } }])
    await clock.advance(1_000); expect(changes).toEqual([])
    latest().confirm()
    // Never from within the message: the application is called from a timer.
    expect(changes).toEqual([])
    await clock.advance(0); expect(changes).toEqual([{ reason: "subscribed" }])
    latest().frame({ type: "signal", sub: "s0", kind: "changed", id: "7" }); await clock.advance(0)
    latest().frame({ type: "signal", sub: "s0", kind: "changed" }); await clock.advance(0)
    expect(changes.slice(1)).toEqual([{ reason: "changed", kind: "changed", id: "7" }, { reason: "changed", kind: "changed" }])
  })

  it("the read that `subscribed` causes covers a signal before it", async () => {
    const { watch, clock } = world(); const { changes } = watch()
    latest().ready().confirm(); latest().frame({ type: "signal", sub: "s0", kind: "changed" })
    await clock.advance(1_000); expect(changes).toEqual([{ reason: "subscribed" }])
  })

  it("shares one subscription between equal topics, whatever the order of the parameters, until the last one stops", async () => {
    const { watch, clock } = world()
    const first = watch("orders", { a: "1", b: "2" }); const second = watch("orders", { b: "2", a: "1" }); const other = watch("orders", { a: "1", b: "3" })
    latest().ready(); expect(latest().subs()).toEqual(["s0", "s1"])
    latest().confirm(); await clock.advance(0)
    const late = watch("orders", { a: "1", b: "2" }); expect(late.changes).toEqual([])
    await clock.advance(0); expect(late.changes).toEqual([{ reason: "subscribed" }]); expect(latest().subs()).toHaveLength(2)
    latest().frame({ type: "signal", sub: "s0", kind: "k" }); await clock.advance(0)
    expect([first, second, late, other].map(({ changes }) => changes.length)).toEqual([2, 2, 2, 1])
    first.stop(); first.stop(); second.stop(); expect(latest().sent.filter(({ type }) => type === "unsubscribe")).toEqual([])
    late.stop(); expect(latest().sent.at(-1)).toEqual({ type: "unsubscribe", sub: "s0" })
    latest().frame({ type: "signal", sub: "s0", kind: "k" }); latest().frame({ type: "ended", sub: "s0" }); await clock.advance(0)
    expect([first, second, late].map(({ changes, ends }) => [changes.length, ends.length])).toEqual([[2, 0], [2, 0], [2, 0]])
    // A new subscription gets a new id, so the answer to the old one cannot be taken for its own.
    watch("orders", { a: "1", b: "2" }); expect(latest().sent.at(-1)).toMatchObject({ type: "subscribe", sub: "s2" })
  })

  it("copies the parameters", () => {
    const { client } = world(); const params = { id: "1" }; const also = { topic: "x", params: { id: "2" } }
    client.subscribe("orders", params, () => undefined, { also: [also] }); params.id = "9"; also.params.id = "9"; latest().ready()
    expect(latest().sent.map((frame) => frame.params)).toEqual([{ id: "1" }, { id: "2" }])
  })

  it("watches the other topics too, and reports first when all are confirmed", async () => {
    const { watch, clock } = world()
    const { changes, stop } = watch("orders", {}, { also: [{ topic: "customers", params: {} }, { topic: "orders", params: {} }] })
    latest().ready(); expect(latest().subs()).toEqual(["s0", "s1"])
    latest().confirm("s0"); latest().frame({ type: "signal", sub: "s0", kind: "k" }); await clock.advance(10); expect(changes).toEqual([])
    latest().confirm("s1"); await clock.advance(0); expect(changes).toEqual([{ reason: "subscribed" }])
    latest().frame({ type: "signal", sub: "s1", kind: "k" }); await clock.advance(0); expect(changes).toHaveLength(2)
    stop(); expect(latest().sent.slice(-2)).toEqual([{ type: "unsubscribe", sub: "s0" }, { type: "unsubscribe", sub: "s1" }])
  })
})

describe("refused and ended topics", () => {
  it.each([["refused", { reason: "denied" }, "denied"], ["refused", { reason: "limit" }, "limit"], ["ended", {}, "ended"]] as const)("reports %s and does not ask again (%o)", async (type, extra, reason) => {
    const { watch, clock } = world(); const { changes, ends } = watch("orders", { id: "1" }); const kept = watch("customers")
    latest().ready(); latest().frame({ type, sub: "s0", ...extra })
    expect(ends).toEqual([{ reason, target: { topic: "orders", params: { id: "1" } } }])
    expect(latest().sent.filter((frame) => frame.type === "unsubscribe")).toEqual([])
    latest().confirm("s1"); await clock.advance(0); expect(changes).toEqual([]); expect(kept.changes).toHaveLength(1)
    latest().end(); await clock.advance(500); latest().ready()
    expect(Socket.all).toHaveLength(2); expect(latest().sent).toEqual([{ type: "subscribe", sub: "s2", topic: "customers", params: {} }])
    // The application may ask again itself.
    watch("orders", { id: "1" }); expect(latest().sent.at(-1)).toMatchObject({ sub: "s3", topic: "orders" })
  })

  it("a refused extra topic is reported and the rest goes on; a refused first topic ends all", async () => {
    const { watch, clock } = world(); const also = [{ topic: "customers", params: {} }]
    const one = watch("orders", {}, { also }); const two = watch("invoices", {}, { also })
    latest().ready(); latest().confirm("s0"); latest().frame({ type: "refused", sub: "s1", reason: "denied" }); await clock.advance(0)
    expect(one.ends).toEqual([{ reason: "denied", target: also[0] }]); expect(two.ends).toEqual(one.ends)
    expect(one.changes).toEqual([{ reason: "subscribed" }]); expect(two.changes).toEqual([])
    const three = watch("carts", {}, { also }); expect(latest().subs()).toEqual(["s0", "s1", "s2", "s3", "s4"])
    latest().frame({ type: "refused", sub: "s3", reason: "denied" })
    expect(three.ends).toEqual([{ reason: "denied", target: { topic: "carts", params: {} } }])
    expect(latest().sent.at(-1)).toEqual({ type: "unsubscribe", sub: "s4" })
  })

  it("works without onEnd, and one subscriber may stop another while they are told", () => {
    const { client } = world(); const ends: string[] = []
    let stopSecond = (): void => undefined
    client.subscribe("orders", {}, () => undefined, { onEnd: () => { ends.push("first"); stopSecond() } })
    stopSecond = client.subscribe("orders", {}, () => undefined, { onEnd: () => { ends.push("second") } })
    client.subscribe("orders", {}, () => undefined)
    latest().ready(); latest().frame({ type: "ended", sub: "s0" })
    expect(ends).toEqual(["first"])
  })
})

describe("connecting again", () => {
  it("does not call a topic confirmed that was confirmed on the lost connection only", async () => {
    const { watch, clock } = world({ baseDelayMs: 100 }); const first = watch(); latest().ready().confirm(); await clock.advance(0)
    latest().end(); const late = watch(); await clock.advance(1_000)
    latest().ready(); await clock.advance(0); expect([first, late].map(({ changes }) => changes.length)).toEqual([1, 0])
    latest().confirm(); await clock.advance(0)
    expect(late.changes).toEqual([{ reason: "subscribed" }]); expect(first.changes).toEqual([{ reason: "subscribed" }, { reason: "gap" }])
  })

  it("a signal that comes while a spread gap waits is reported at once, with the gap", async () => {
    const { watch, clock } = world({ gapSpreadMs: 1_000 }); const { changes } = watch(); latest().ready().confirm(); await clock.advance(0)
    latest().frame({ type: "gap" }); await clock.advance(0); expect(changes).toHaveLength(1)
    latest().frame({ type: "signal", sub: "s0", kind: "k" }); await clock.advance(0); expect(changes.slice(1)).toEqual([{ reason: "gap" }])
    await clock.advance(2_000); expect(changes).toHaveLength(2)
  })

  it("waits a random time with a growing limit and a cap, subscribes again and reports a gap", async () => {
    const { client, watch, clock } = world({ baseDelayMs: 100, maxDelayMs: 1_000 }); const { changes } = watch()
    latest().ready().confirm(); await clock.advance(0)
    const waits: number[] = []
    for (let index = 0; index < 6; index++) {
      const count = Socket.all.length; latest().end(); expect(client.state).toBe("waiting")
      const from = clock.time
      while (Socket.all.length === count) await clock.advance(1)
      waits.push(clock.time - from)
    }
    expect(waits).toEqual([50, 100, 200, 400, 500, 500])
    expect(latest().sent).toEqual([]); expect(changes).toHaveLength(1)
    latest().ready(); expect(latest().subs()).toEqual(["s1"]); await clock.advance(5); expect(changes).toHaveLength(1)
    latest().confirm(); await clock.advance(0); expect(changes).toEqual([{ reason: "subscribed" }, { reason: "gap" }])
  })

  it("starts with a short wait again only after a connection that lasted", async () => {
    const { watch, clock } = world({ baseDelayMs: 100 }); watch()
    const reconnect = async (ms: number) => { const count = Socket.all.length; await clock.advance(ms - 1); expect(Socket.all).toHaveLength(count); await clock.advance(1); expect(Socket.all).toHaveLength(count + 1) }
    latest().ready(); latest().end(); await reconnect(50)
    latest().ready(); await clock.advance(9_999); latest().end(); await reconnect(100)
    latest().ready(); await clock.advance(10_000); latest().end(); await reconnect(50)
    // Time spent waiting for the server does not count.
    await clock.advance(12_000); latest().end(); await reconnect(100)
  })

  it("does not overflow after many failures", async () => {
    const { watch, clock } = world({ baseDelayMs: 1, maxDelayMs: 2 }); watch()
    for (let index = 0; index < 1_100; index++) { latest().end(); await clock.advance(1) }
    expect(Socket.all).toHaveLength(1_101)
  })

  it.each(Object.entries(LIVE_CLOSE_CODES))("close code of %s", async (reason, code) => {
    const { client, watch, clock, stops } = world(); watch(); latest().ready(); latest().end(code)
    const stopped = reason === "accessEnded" || reason === "protocolError"
    expect(client.state).toBe(stopped ? "stopped" : "waiting"); expect(stops).toEqual(stopped ? [reason] : [])
    await clock.advance(1_000); expect(Socket.all).toHaveLength(stopped ? 1 : 2)
  })

  it("after a stop it waits for resume, keeps its subscriptions and takes new ones", async () => {
    const { client, watch, clock } = world(); const old = watch(); latest().ready().confirm(); await clock.advance(0)
    client.resume(); expect(Socket.all).toHaveLength(1)
    latest().end(4401); const added = watch("customers"); expect(Socket.all).toHaveLength(1)
    client.resume(); expect(client.state).toBe("connecting"); expect(Socket.all).toHaveLength(2)
    latest().ready().confirm(); await clock.advance(0)
    expect(old.changes.at(-1)).toEqual({ reason: "gap" }); expect(added.changes).toEqual([{ reason: "subscribed" }])
    old.stop(); added.stop(); latest().end(4401); client.resume(); expect(client.state).toBe("idle"); expect(Socket.all).toHaveLength(2)
  })

  it("does not connect without subscriptions, and connects for a new one", async () => {
    const { client, watch, clock } = world()
    const first = watch(); latest().ready(); first.stop(); latest().end(); expect(client.state).toBe("idle")
    await clock.advance(60_000); expect(Socket.all).toHaveLength(1)
    const second = watch(); expect(Socket.all).toHaveLength(2); latest().end(); second.stop(); expect(client.state).toBe("waiting")
    await clock.advance(60_000); expect(client.state).toBe("idle"); expect(Socket.all).toHaveLength(2)
  })

  it("gives up a connection that does not become ready, and one that cannot be made", async () => {
    const { client, watch, clock } = world({ connectTimeoutMs: 500, baseDelayMs: 100 }); watch(); const first = latest()
    await clock.advance(499); expect(first.closes).toBe(0)
    await clock.advance(1); expect(first.closes).toBe(1); expect(client.state).toBe("waiting")
    // What the abandoned socket does is not heard; its error still has a listener.
    first.end(4401); first.ready(); expect(client.state).toBe("waiting"); expect(first.onerror).toBeTypeOf("function"); first.onerror!({} as never)
    class Failing { constructor() { throw new Error("blocked") } }
    const failing = world({ WebSocket: Failing as never }); failing.watch(); expect(failing.client.state).toBe("waiting")
  })
})

describe("keeping the connection", () => {
  it("pings three times in the server's idle time while it is answered", async () => {
    const { client, watch, clock } = world(); watch(); const socket = latest().ready(9_000)
    const pings = () => socket.sent.filter(({ type }) => type === "ping").length
    await clock.advance(2_999); expect(pings()).toBe(0)
    await clock.advance(1); expect(pings()).toBe(1); expect(socket.sent.at(-1)).toEqual({ type: "ping" })
    for (let index = 0; index < 5; index++) { socket.frame({ type: "pong" }); await clock.advance(3_000) }
    expect(pings()).toBe(6); expect(client.state).toBe("open")
  })

  it("connects again when a ping is not answered in a whole interval", async () => {
    const { client, watch, clock } = world(); watch(); const socket = latest().ready(9_000)
    await clock.advance(5_999); expect(client.state).toBe("open")
    await clock.advance(1); expect(client.state).toBe("waiting"); expect(socket.closes).toBe(1)
  })

  it("survives a socket that throws when it is closing", async () => {
    const { client, watch, clock } = world(); const { stop } = watch(); latest().ready(9_000); latest().broken = true
    latest().close = () => { throw new Error("closed") }
    stop(); watch("x"); await clock.advance(6_000); expect(client.state).toBe("waiting")
  })

  it.each(["", "null", "[]", "7", "{}", "{\"type\":1}", "{\"type\":\"new\"}", "{\"type\":\"signal\",\"sub\":\"zz\",\"kind\":\"k\"}", "{\"type\":\"subscribed\"}"])("ignores the message %s", async (text) => {
    const { client, watch, clock } = world(); const { changes } = watch(); latest().ready().confirm(); await clock.advance(0)
    latest().frame(text); latest().onmessage!({ data: new ArrayBuffer(2) } as never); latest().ready(1); await clock.advance(10)
    expect(client.state).toBe("open"); expect(changes).toHaveLength(1); expect(latest().subs()).toHaveLength(1)
  })

  it.each([0, -1, Number.NaN, "9"])("ignores a ready with idleMs %s", (idleMs) => {
    const { client, watch } = world(); watch(); latest().frame({ type: "ready", idleMs }); expect(client.state).toBe("connecting")
  })
})

describe("grouping changes", () => {
  it("calls at once, then at most once per interval with a last call for what came in between", async () => {
    const { watch, clock } = world({ minIntervalMs: 100 }); const { changes } = watch(); const fast = watch("orders", {}, { minIntervalMs: 0 })
    latest().ready().confirm(); await clock.advance(0); expect(changes).toHaveLength(1)
    for (let index = 0; index < 9; index++) { latest().frame({ type: "signal", sub: "s0", kind: "changed", id: String(index) }); await clock.advance(10) }
    expect(changes).toHaveLength(1); expect(fast.changes).toHaveLength(10)
    await clock.advance(10); expect(changes).toEqual([{ reason: "subscribed" }, { reason: "changed", kind: "changed" }])
    await clock.advance(1_000); expect(changes).toHaveLength(2)
    latest().frame({ type: "signal", sub: "s0", kind: "changed", id: "1" }); await clock.advance(0); expect(changes).toHaveLength(3)
  })

  it("keeps what all grouped signals share", async () => {
    const { watch, clock } = world(); const { changes } = watch(); latest().ready().confirm(); await clock.advance(0)
    const both = async (...frames: object[]) => { for (const frame of frames) latest().frame({ type: "signal", sub: "s0", ...frame }); await clock.advance(0); return changes.at(-1) }
    expect(await both({ kind: "a", id: "1" }, { kind: "a", id: "1" })).toEqual({ reason: "changed", kind: "a", id: "1" })
    expect(await both({ kind: "a", id: "1" }, { kind: "b", id: "1" })).toEqual({ reason: "changed", id: "1" })
    expect(await both({ kind: "a" }, { kind: "a", id: "1" }, { kind: "a", id: "1" })).toEqual({ reason: "changed", kind: "a" })
  })

  it("spreads the reads after a gap, and a gap wins over a change", async () => {
    const { watch, clock } = world({ gapSpreadMs: 200 }); const { changes } = watch(); const pending = watch("later")
    latest().ready().confirm("s0"); await clock.advance(0)
    latest().frame({ type: "gap" }); await clock.advance(99); expect(changes).toHaveLength(1)
    await clock.advance(1); expect(changes.slice(1)).toEqual([{ reason: "gap" }]); expect(pending.changes).toEqual([])
    latest().frame({ type: "gap" }); latest().frame({ type: "signal", sub: "s0", kind: "k" }); await clock.advance(0)
    expect(changes.slice(2)).toEqual([{ reason: "gap" }]); await clock.advance(1_000); expect(changes).toHaveLength(3)
    latest().frame({ type: "signal", sub: "s0", kind: "k" }); latest().frame({ type: "gap" }); await clock.advance(1_000); expect(changes.slice(3)).toEqual([{ reason: "gap" }])
  })
})

describe("closing", () => {
  it("leaves no timer and no socket, and calls nobody afterwards", async () => {
    const { client, watch, clock, stops } = world(); const { changes, stop } = watch(); const socket = latest().ready().confirm()
    expect(clock.timers.size).toBeGreaterThan(1)
    client.close(); client.close(); client.resume()
    expect(clock.timers.size).toBe(0); expect(socket.closes).toBe(1); expect(client.state).toBe("closed")
    socket.end(4401); stop(); await clock.advance(60_000); expect(changes).toEqual([]); expect(stops).toEqual([]); expect(Socket.all).toHaveLength(1)
    expect(() => watch()).toThrow("the client is closed")
  })

  it("also while it waits, and from within a callback", async () => {
    const { client, watch, clock } = world(); watch(); latest().end(); client.close(); expect(clock.timers.size).toBe(0)
    const inside = world(); const calls: string[] = []
    inside.client.subscribe("a", {}, () => { calls.push("a"); inside.client.close() }); inside.client.subscribe("b", {}, () => { calls.push("b") })
    latest().ready().confirm(); await inside.clock.advance(1_000); expect(calls).toEqual(["a"]); expect(inside.clock.timers.size).toBe(0)
  })

  it("a stopped subscription is not called for what was already due", async () => {
    const { watch, clock } = world(); const { changes, stop } = watch(); latest().ready().confirm(); stop(); await clock.advance(10); expect(changes).toEqual([])
  })
})

describe("the application's errors", () => {
  it("are reported and hold nobody back", async () => {
    const { client, watch, clock, errors } = world(); const thrown = new Error("thrown"); const rejected = new Error("rejected")
    client.subscribe("a", {}, () => { throw thrown }); client.subscribe("a", {}, async () => { throw rejected }); const { changes } = watch("a")
    latest().ready().confirm(); await clock.advance(0); await settle(); expect(errors).toEqual([thrown, rejected]); expect(changes).toHaveLength(1)
  })

  it("go to the global reportError by default, and nowhere without one", async () => {
    const report = vi.fn(() => { throw new Error("again") })
    for (const global of [report, undefined]) {
      vi.stubGlobal("reportError", global)
      try {
        const { client, clock } = world({ onError: undefined as never }); client.subscribe("a", {}, () => { throw new Error("x") }); latest().ready().confirm(); await clock.advance(0)
      } finally { vi.unstubAllGlobals() }
    }
    expect(report).toHaveBeenCalledTimes(1)
  })
})

describe("settings", () => {
  it.each(["https://api.example.com/live", "/live", "wss://api.example.com/live?token=x", "wss://api.example.com/live?", "wss://api.example.com/live#a", "wss://user@api.example.com/live", "wss://:pw@api.example.com/live"])("refuses the url %s", (url) => {
    expect(() => createLiveClient({ url, WebSocket: Socket })).toThrow("absolute ws:// or wss:// address")
  })

  it.each([["baseDelayMs", 0], ["maxDelayMs", 0], ["connectTimeoutMs", 0], ["gapSpreadMs", -1], ["minIntervalMs", 1.5], ["minIntervalMs", 2 ** 31]] as const)("refuses %s %s", (name, value) => {
    expect(() => createLiveClient({ url: "ws://localhost/live", WebSocket: Socket, [name]: value })).toThrow(`${name} must be a whole number`)
    if (name === "minIntervalMs") expect(() => world().watch("a", {}, { minIntervalMs: value })).toThrow(ConfigurationError)
  })

  it("uses the runtime's WebSocket, and refuses to start without one", () => {
    vi.stubGlobal("WebSocket", Socket)
    try { createLiveClient({ url: "ws://localhost/live", gapSpreadMs: 0 }).subscribe("a", {}, () => undefined).call(undefined); expect(Socket.all).toHaveLength(1); latest().end() } finally { vi.unstubAllGlobals() }
    vi.stubGlobal("WebSocket", undefined)
    try { expect(() => createLiveClient({ url: "ws://localhost/live" })).toThrow("this runtime has no WebSocket") } finally { vi.unstubAllGlobals() }
    expect(() => world().client.subscribe("a", {}, undefined as never)).toThrow("it has no onChange")
    expect([LIVE_ENTITY_LIST_TOPIC, LIVE_ENTITY_RECORD_TOPIC]).toEqual(["entity.list", "entity.record"])
  })

  it("has documented defaults", async () => {
    const { watch, clock } = world(); watch(); await clock.advance(14_999); expect(latest().closes).toBe(0); await clock.advance(1); expect(latest().closes).toBe(1)
    await clock.advance(499); expect(Socket.all).toHaveLength(1); await clock.advance(1); expect(Socket.all).toHaveLength(2)
    for (let index = 0; index < 8; index++) { latest().end(); await clock.advance(15_000) }
    expect(Socket.all).toHaveLength(10); latest().end(); await clock.advance(14_999); expect(Socket.all).toHaveLength(10)
  })
})
