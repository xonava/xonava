import { afterEach, describe, expect, it, vi } from "vitest"
import { CapabilityError, ForbiddenError, NotFoundError, RateLimitError, UnauthorizedError, UnavailableError, ValidationError, type RequestContext } from "../../domain"
import { createInMemoryLiveBus, liveGapBatch, type LiveBus, type LiveMessage } from ".."
import { FakeSocket, START, contextOf, deferred, scopeOf, settle, world, type Caller } from "./support"

afterEach(() => { vi.useRealTimers() })

describe("admission", () => {
  it("resolves the caller before the socket exists, then says ready", async () => {
    const { hub, connect, metrics, events } = world()
    const { socket, resolve } = await connect()
    expect(resolve).toHaveBeenCalledTimes(1)
    expect(socket.frames).toEqual([{ type: "ready", idleMs: 90_000 }])
    expect(hub.connectionCount).toBe(1)
    expect(metrics).toEqual([["xonava.live.connections", 1, {}]])
    expect(events.map(({ name }) => name)).toEqual(["live.connection.opened"])
  })

  it.each<[string, () => Promise<RequestContext>, string]>([
    ["an anonymous caller", async () => contextOf({ anonymous: true }), "UNAUTHORIZED"],
    ["an expired caller", async () => contextOf({ expiresAt: START }), "UNAUTHORIZED"],
    ["a scope id of another scope", async () => ({ ...contextOf(), scopeId: scopeOf("t2") }), "CONFIGURATION_ERROR"],
    ["a refusing resolver", async () => { throw new ForbiddenError() }, "FORBIDDEN"],
  ])("refuses %s and keeps no place", async (_name, resolve, code) => {
    const { hub, clock } = world({ limits: { maxConnections: 1 } })
    for (let round = 0; round < 3; round++) await expect(hub.admit(resolve)).rejects.toMatchObject({ code })
    expect(clock.timers.size).toBe(0)
    await expect(hub.admit(async () => contextOf({ expiresAt: START + 1 }))).resolves.toBeDefined()
  })

  it("stops waiting for a resolver that does not answer, and aborts it", async () => {
    const { hub, clock } = world()
    let signal: AbortSignal | undefined
    const refused = expect(hub.admit((given) => { signal = given; return new Promise(() => undefined) })).rejects.toMatchObject({ code: "TIMEOUT" })
    await settle(); await clock.advance(9_999); expect(signal!.aborted).toBe(false)
    await clock.advance(1); await refused
    expect(signal!.aborted).toBe(true)
    expect(clock.timers.size).toBe(0)
  })

  it("counts callers that arrive together against the process limit", async () => {
    const { hub, events } = world({ limits: { maxConnections: 2 } })
    const results = await Promise.allSettled([1, 2, 3].map((id) => hub.admit(async () => contextOf({ id: `u${id}` }))))
    expect(results.map(({ status }) => status)).toEqual(["fulfilled", "fulfilled", "rejected"])
    expect((results[2] as PromiseRejectedResult).reason).toBeInstanceOf(UnavailableError)
    expect(events).toMatchObject([{ name: "live.connection.refused", severity: "warn", attributes: { reason: "process_limit" } }])
  })

  it("limits one caller in one scope, and gives a place back when a connection ends", async () => {
    const { hub, connect, events } = world({ limits: { maxConnectionsPerPrincipal: 2 } })
    const first = await connect(); await connect()
    await expect(connect()).rejects.toBeInstanceOf(RateLimitError)
    expect(events.at(-1)).toMatchObject({ name: "live.connection.refused", attributes: { reason: "principal_limit" } })
    await connect({ id: "u2" }); await connect({ tenant: "t2" }); await connect({ subject: "u9" })
    first.handle.closed()
    await connect()
    await expect(connect()).rejects.toBeInstanceOf(RateLimitError)
    expect(hub.connectionCount).toBe(5)
  })

  it("gives the place back on release, once, and when the socket never comes", async () => {
    const { hub, clock } = world({ limits: { maxConnections: 1 } })
    const admission = await hub.admit(async () => contextOf())
    admission.release(); admission.release()
    const late = new FakeSocket()
    admission.open(late)
    expect(late).toMatchObject({ closedWith: 4401, frames: [] })
    const second = await hub.admit(async () => contextOf())
    await clock.advance(9_000)
    await expect(hub.admit(async () => contextOf())).rejects.toBeInstanceOf(UnavailableError)
    await clock.advance(1_000)
    expect(clock.timers.size).toBe(0)
    const third = await hub.admit(async () => contextOf())
    const socket = new FakeSocket(); second.open(socket)
    expect(socket.closedWith).toBe(4401)
    const good = new FakeSocket(); third.open(good); third.release()
    expect(good.closedWith).toBeUndefined()
    expect(() => third.open(new FakeSocket())).toThrow("already used")
    expect(hub.connectionCount).toBe(1)
  })

  it("does not open for a caller revoked between admission and the socket, or while being resolved", async () => {
    const { hub, bus } = world()
    const admission = await hub.admit(async () => contextOf())
    await hub.revoke({ scopeId: scopeOf(), principalId: "u1" })
    const socket = new FakeSocket(); await admission.open(socket).receive('{"type":"ping"}')
    expect(socket).toMatchObject({ closedWith: 4401, reason: "accessEnded", frames: [] })

    for (const target of [{ principalId: "u1" }, { sessionId: "login-1" }, { everyone: true as const }]) {
      const answer = deferred<RequestContext>()
      const pending = hub.admit(() => answer.promise)
      await settle()
      await hub.revoke({ scopeId: scopeOf(), ...target } as never)
      answer.resolve(contextOf({ session: "login-1" }))
      await expect(pending).rejects.toBeInstanceOf(UnauthorizedError)
    }
    const answer = deferred<RequestContext>()
    const pending = hub.admit(() => answer.promise)
    await settle()
    await hub.revoke({ scopeId: scopeOf("t2"), principalId: "u1" }); await hub.revoke({ scopeId: scopeOf(), principalId: "u2" })
    answer.resolve(contextOf())
    await expect(pending).resolves.toBeDefined()
    expect(bus).toBeDefined()
  })

  it("needs the bus, and tries it again for the next caller", async () => {
    const inner = createInMemoryLiveBus()
    let down = true
    const subscribe = vi.fn<LiveBus["subscribe"]>((listener) => (down ? Promise.reject(new Error("down")) : inner.subscribe(listener)))
    const { hub, events, connect } = world({ bus: { publish: inner.publish.bind(inner), subscribe } })
    const resolve = vi.fn(async () => contextOf())
    await expect(hub.admit(resolve)).rejects.toBeInstanceOf(UnavailableError)
    expect(resolve).not.toHaveBeenCalled()
    expect(events).toMatchObject([{ name: "live.bus.subscribe_failed", severity: "error", attributes: { errorCode: "UNKNOWN" } }])
    down = false
    await connect(); await connect()
    expect(subscribe).toHaveBeenCalledTimes(2)
  })
})

describe("a bus that does not answer", () => {
  it("is asked again for the next caller, and a late answer is ended", async () => {
    vi.useFakeTimers()
    const inner = createInMemoryLiveBus()
    const late = deferred<() => Promise<void>>(); const stop = vi.fn(async () => undefined)
    const subscribe = vi.fn<LiveBus["subscribe"]>((listener) => inner.subscribe(listener)).mockReturnValueOnce(late.promise).mockImplementationOnce(() => { throw new Error("broken") })
    const { hub, connect, events } = world({ bus: { publish: inner.publish.bind(inner), subscribe } })
    const refused = expect(hub.admit(async () => contextOf())).rejects.toBeInstanceOf(UnavailableError)
    await vi.advanceTimersByTimeAsync(5_000); await refused
    expect(events[0]).toMatchObject({ name: "live.bus.subscribe_failed", attributes: { errorCode: "TIMEOUT" } })
    await expect(hub.admit(async () => contextOf())).rejects.toBeInstanceOf(UnavailableError)
    await connect(); expect(subscribe).toHaveBeenCalledTimes(3)
    late.resolve(stop); await settle(); expect(stop).toHaveBeenCalledTimes(1)
  })
})

describe("subscriptions", () => {
  it("delivers a signal of the topic, its parameters and the scope, and nothing else", async () => {
    const { connect, signal, clock, authorize, metrics, bus } = world()
    const { socket, subscribe } = await connect()
    await subscribe()
    expect(authorize.mock.calls[0]![0].identity.actor.id).toBe("u1"); expect(authorize.mock.calls[0]![1]).toEqual({ id: "o1" })
    expect(socket.last()).toEqual({ type: "subscribed", sub: "a" })
    await signal("o2"); await signal("o1", { tenant: "t2" }); await bus.publish(scopeOf(), [{ topic: "orders", kind: "changed" }])
    await clock.advance(100)
    expect(socket.types).toEqual(["ready", "subscribed"])
    await signal("o1", { id: "o1" }); await signal("o1")
    await clock.advance(49); expect(socket.frames).toHaveLength(2)
    await clock.advance(1)
    expect(socket.frames.slice(2)).toEqual([{ type: "signal", sub: "a", kind: "changed", id: "o1" }, { type: "signal", sub: "a", kind: "changed" }])
    expect(metrics.filter(([name]) => name === "xonava.live.signals")).toHaveLength(2)
  })

  it("sends equal signals within the window once, and each when the window is 0", async () => {
    const grouped = world(); const each = world({ timings: { coalesceMs: 0 } })
    for (const { connect, signal, clock } of [grouped, each]) {
      const { socket, subscribe } = await connect(); await subscribe()
      for (let index = 0; index < 5; index++) await signal()
      await signal("o1", { kind: "gone" })
      if (clock === each.clock) expect(socket.frames.slice(2)).toHaveLength(6)
      await clock.advance(50)
      expect(socket.frames.slice(2)).toHaveLength(clock === each.clock ? 6 : 2)
      await signal(); await clock.advance(50)
      expect(socket.last()).toEqual({ type: "signal", sub: "a", kind: "changed" })
    }
  })

  it("replaces more held signals than it keeps with one gap", async () => {
    const { connect, bus, clock } = world()
    const { socket, subscribe } = await connect(); await subscribe(); await subscribe("b", "o2")
    const messages = (count: number): LiveMessage[] => Array.from({ length: count }, (_, index) => ({ topic: "orders?id=o1", kind: "changed", id: String(index) }))
    await bus.publish(scopeOf(), messages(256)); await clock.advance(50)
    expect(socket.frames.slice(3)).toHaveLength(256)
    await bus.publish(scopeOf(), [{ topic: "orders?id=o2", kind: "changed" }, ...messages(258)]); await clock.advance(50)
    expect(socket.frames.slice(259)).toEqual([{ type: "gap" }])
    await bus.publish(scopeOf(), messages(256)); await clock.advance(50)
    expect(socket.frames.slice(260)).toHaveLength(256)
  })

  it("holds as many signals as maxHeldSignals says", async () => {
    const { connect, bus, clock } = world({ limits: { maxHeldSignals: 2 } })
    const { socket, subscribe } = await connect(); await subscribe()
    const messages = (count: number): LiveMessage[] => Array.from({ length: count }, (_, index) => ({ topic: "orders?id=o1", kind: "changed", id: String(index) }))
    await bus.publish(scopeOf(), messages(2)); await clock.advance(50)
    expect(socket.frames.slice(-2)).toMatchObject([{ type: "signal" }, { type: "signal" }])
    await bus.publish(scopeOf(), messages(3)); await clock.advance(50)
    expect(socket.frames.at(-1)).toEqual({ type: "gap" })
  })

  it("gives an unknown topic, invalid parameters and a missing permission the same refusal", async () => {
    const { connect, authorize, events, signal, clock } = world()
    const { socket, send, subscribe } = await connect()
    authorize.mockReturnValueOnce(false); await subscribe()
    for (const error of [new ForbiddenError(), new UnauthorizedError(), new CapabilityError(), new NotFoundError(), new ValidationError("x")]) { authorize.mockRejectedValueOnce(error); await subscribe() }
    authorize.mockReturnValueOnce("yes" as never); await subscribe()
    await send({ type: "subscribe", sub: "a", topic: "guessed", params: {} })
    await subscribe("a", "not valid!")
    expect(socket.frames.slice(1)).toEqual(Array.from({ length: 9 }, () => ({ type: "refused", sub: "a", reason: "denied" })))
    const labels = events.filter(({ name }) => name === "live.subscription.refused").map(({ attributes }) => attributes)
    expect(labels[0]).toEqual({ topic: "orders", reason: "denied" })
    expect(labels[7]).toEqual({ topic: "unknown", reason: "denied" })
    await signal(); await clock.advance(50)
    expect(socket.types).not.toContain("signal")
    await subscribe()
    expect(socket.last()).toEqual({ type: "subscribed", sub: "a" })
  })

  it("closes when a check cannot answer: it throws or does not end", async () => {
    const { connect, authorize, clock, events } = world()
    const first = await connect()
    authorize.mockRejectedValueOnce(new Error("private detail")); await first.subscribe()
    expect(first.socket).toMatchObject({ closedWith: 4503, reason: "checkFailed" })
    expect(events.find(({ name }) => name === "live.check.failed")).toMatchObject({ severity: "error", attributes: { stage: "subscribe", errorCode: "UNKNOWN" } })
    expect(JSON.stringify([events, first.socket.frames])).not.toContain("private")
    const second = await connect()
    let signal: AbortSignal | undefined
    authorize.mockImplementationOnce((_context, _params, io) => { signal = io.signal; return new Promise(() => undefined) })
    void second.subscribe(); await clock.advance(9_999); expect(second.socket.closedWith).toBeUndefined()
    await clock.advance(1)
    expect(second.socket.closedWith).toBe(4503)
    expect(signal!.aborted).toBe(true)
  })

  it("limits the subscriptions of a connection, those being authorized included", async () => {
    const { connect, authorize } = world({ limits: { maxSubscriptionsPerConnection: 2 } })
    const { socket, subscribe, send } = await connect()
    const answer = deferred<boolean>(); authorize.mockReturnValueOnce(answer.promise)
    void subscribe("a"); await subscribe("b"); await subscribe("c")
    expect(socket.last()).toEqual({ type: "refused", sub: "c", reason: "limit" })
    await send({ type: "unsubscribe", sub: "b" }); await subscribe("c")
    expect(socket.last()).toEqual({ type: "subscribed", sub: "c" })
  })

  it("closes for a subscription id in use, also while it is being authorized", async () => {
    const { connect, authorize } = world()
    const first = await connect(); await first.subscribe(); await first.subscribe()
    expect(first.socket.closedWith).toBe(4400)
    const second = await connect(); authorize.mockReturnValueOnce(new Promise(() => undefined))
    void second.subscribe(); await second.subscribe()
    expect(second.socket.closedWith).toBe(4400)
  })

  it("sends nothing after ended: unsubscribe with a signal waiting", async () => {
    const { connect, signal, clock } = world()
    const { socket, subscribe, send } = await connect(); await subscribe(); await subscribe("b")
    await signal(); await send({ type: "unsubscribe", sub: "a" })
    await signal(); await clock.advance(50)
    expect(socket.frames.slice(3)).toEqual([{ type: "ended", sub: "a" }, { type: "signal", sub: "b", kind: "changed" }])
    await send({ type: "unsubscribe", sub: "a" }); await send({ type: "unsubscribe", sub: "never" })
    expect(socket.frames).toHaveLength(5)
  })

  it("does not subscribe after an unsubscribe, a close or a revocation during authorization", async () => {
    const { hub, connect, authorize, signal, clock } = world()
    for (const act of ["unsubscribe", "close", "revoke"] as const) {
      const { socket, subscribe, send, handle } = await connect()
      const answer = deferred<boolean>(); authorize.mockReturnValueOnce(answer.promise)
      const done = subscribe()
      await settle()
      if (act === "unsubscribe") await send({ type: "unsubscribe", sub: "a" })
      else if (act === "close") handle.closed()
      else await hub.revoke({ scopeId: scopeOf(), principalId: "u1" })
      answer.resolve(true); await done
      await signal(); await clock.advance(50)
      expect(socket.types).toEqual(act === "unsubscribe" ? ["ready", "ended"] : ["ready"])
      expect(socket.closedWith).toBe(act === "revoke" ? 4401 : undefined)
      handle.closed()
    }
  })

  it("does not take the answer of an earlier subscription with the same id", async () => {
    const { connect, authorize } = world()
    const { socket, subscribe, send } = await connect()
    const old = deferred<boolean>(); const fresh = deferred<boolean>()
    authorize.mockReturnValueOnce(old.promise).mockReturnValueOnce(fresh.promise)
    const first = subscribe(); await send({ type: "unsubscribe", sub: "a" }); const second = subscribe("a", "o2")
    old.resolve(true); await first
    expect(socket.types).toEqual(["ready", "ended"])
    fresh.resolve(false); await second
    expect(socket.last()).toEqual({ type: "refused", sub: "a", reason: "denied" })
  })
})

describe("what a client may send", () => {
  it.each<[string, unknown, number]>([
    ["bytes", new Uint8Array(3), 4400], ["not JSON", "hello", 4400], ["an unknown field", { type: "ping", token: "x" }, 4400], ["a control message", { type: "xonava.live.revoke" }, 4400],
    ["too much text", "x".repeat(4_097), 4413], ["too many bytes", "é".repeat(2_049), 4413],
  ])("closes for %s", async (_name, data, code) => {
    const { connect } = world()
    const { socket, handle } = await connect()
    await handle.receive(typeof data === "object" && !(data instanceof Uint8Array) ? JSON.stringify(data) : data)
    expect(socket.closedWith).toBe(code)
    await handle.receive('{"type":"ping"}')
    expect(socket.types).toEqual(["ready"])
    expect(socket.closes).toBe(1)
  })

  it("reads a message of exactly the limit, and answers a ping", async () => {
    const { connect } = world()
    const { socket, send } = await connect()
    await send(`{"type":"ping"}${" ".repeat(4_096 - 15)}`)
    expect(socket.last()).toEqual({ type: "pong" })
  })

  it("allows the rate as a burst, and then as time passes", async () => {
    const { connect, clock } = world({ limits: { maxInboundMessagesPer10s: 10 } })
    const { socket, send } = await connect()
    const ping = () => send({ type: "ping" })
    for (let index = 0; index < 10; index++) await ping()
    await clock.advance(1_000); await ping()
    expect(socket.closedWith).toBeUndefined()
    await clock.advance(60_000)
    for (let index = 0; index < 10; index++) await ping()
    expect(socket.closedWith).toBeUndefined()
    await clock.advance(999); await ping()
    expect(socket).toMatchObject({ closedWith: 4429, reason: "rateExceeded" })
  })

  it("closes an idle connection, and not one that is heard", async () => {
    const { connect, clock } = world()
    const silent = await connect(); const talking = await connect(); const automatic = await connect()
    await clock.advance(60_000); await talking.send({ type: "ping" }); automatic.socket.activity = clock.time
    await clock.advance(29_000); expect(silent.socket.closedWith).toBeUndefined()
    await clock.advance(1_000)
    expect(silent.socket).toMatchObject({ closedWith: 4408, reason: "idle" })
    expect(talking.socket.closedWith).toBeUndefined(); expect(automatic.socket.closedWith).toBeUndefined()
    await clock.advance(60_000)
    expect(talking.socket.closedWith).toBe(4408); expect(automatic.socket.closedWith).toBe(4408)
  })

  it("closes a client that reads too slowly, and one whose socket fails, without touching the others", async () => {
    const { connect, signal, clock, events } = world()
    const slow = await connect(); const broken = await connect(); const good = await connect()
    for (const { subscribe } of [slow, broken, good]) await subscribe()
    slow.socket.buffered = 262_144; broken.socket.send = () => { throw new Error("gone") }
    await signal(); await clock.advance(50)
    expect(slow.socket.last()).toMatchObject({ type: "signal" })
    slow.socket.buffered++
    await signal("o1", { kind: "a" }); await signal("o1", { kind: "b" }); await clock.advance(50)
    expect(slow.socket).toMatchObject({ closedWith: 4430, reason: "slowClient" })
    expect(slow.socket.frames).toHaveLength(3)
    expect(broken.socket.closedWith).toBe(4430)
    expect(good.socket.frames).toHaveLength(5)
    expect(events.filter(({ name }) => name === "live.connection.closed")).toMatchObject([{ severity: "warn", attributes: { reason: "slowClient" } }, { severity: "warn" }])
  })

  it("needs neither buffer size nor activity nor persistence from a connection", async () => {
    const { hub, clock } = world()
    const sent: string[] = []; const close = vi.fn(() => { throw new Error("already closed") })
    const handle = (await hub.admit(async () => contextOf())).open({ send: (text) => sent.push(text), close })
    await handle.receive('{"type":"ping"}')
    expect(sent).toHaveLength(2)
    await clock.advance(90_000)
    expect(close).toHaveBeenCalledWith(4408, "idle")
  })
})

describe("ending access", () => {
  it("checks again within the interval, with the current context, and ends what is no longer allowed", async () => {
    const { connect, authorize, clock, signal } = world()
    const { socket, subscribe, resolve, send } = await connect(); await subscribe(); await subscribe("b", "o2")
    await clock.advance(59_000); expect(resolve).toHaveBeenCalledTimes(1); await send({ type: "ping" })
    authorize.mockImplementation((_context, { id }) => id !== "o1")
    await signal()
    await clock.advance(1_000)
    expect(resolve).toHaveBeenCalledTimes(2)
    expect(socket.frames.slice(3).filter(({ type }) => type !== "pong")).toEqual([{ type: "signal", sub: "a", kind: "changed" }, { type: "ended", sub: "a" }])
    await signal(); await signal("o2"); await clock.advance(50)
    expect(socket.last()).toEqual({ type: "signal", sub: "b", kind: "changed" })
    expect(socket.frames.filter((frame) => frame.type === "signal" && frame.sub === "a")).toHaveLength(1)
    await clock.advance(60_000); expect(resolve).toHaveBeenCalledTimes(3)
  })

  it("drops a signal that waits when the check ends its subscription", async () => {
    const { hub, connect, authorize, clock, signal } = world({ maintenance: "external", timings: { coalesceMs: 5_000 } })
    const { socket, subscribe } = await connect(); await subscribe()
    await clock.advance(60_000)
    await signal(); authorize.mockReturnValue(false); await hub.maintain()
    await clock.advance(10_000)
    expect(socket.types).toEqual(["ready", "subscribed", "ended"])
  })

  it("spreads the checks over the last fifth of the interval", async () => {
    for (const [random, at] of [[0, 60_000], [0.5, 54_000], [0.999999, 49_000]] as const) {
      const { connect, clock } = world({ random: () => random })
      const { resolve } = await connect()
      await clock.advance(at - 1_000); expect(resolve).toHaveBeenCalledTimes(1)
      await clock.advance(1_000); expect(resolve).toHaveBeenCalledTimes(2)
    }
  })

  const callers = (...answers: (Caller | Error | "hang")[]) => {
    let turn = 0
    return () => { const answer = answers[Math.min(turn++, answers.length - 1)]!; return answer === "hang" ? new Promise<RequestContext>(() => undefined) : answer instanceof Error ? Promise.reject(answer) : Promise.resolve(contextOf(answer)) }
  }

  it.each<[string, Caller | Error | "hang", number, boolean]>([
    ["a caller signed out", new UnauthorizedError(), 4401, false], ["another caller", { id: "u2" }, 4401, false], ["another subject", { subject: "u2" }, 4401, false],
    ["another scope", { tenant: "t2" }, 4401, false], ["an expired caller", { expiresAt: START + 60_000 }, 4401, false], ["a failing check", new Error("private"), 4503, true], ["a check without an answer", "hang", 4503, true],
  ])("closes at the check for %s", async (_name, answer, code, reported) => {
    const { connect, clock, events, authorize } = world()
    const { socket, subscribe } = await connect(callers({}, answer)); await subscribe()
    await clock.advance(70_000)
    expect(socket.closedWith).toBe(code)
    expect(events.some(({ name, attributes }) => name === "live.check.failed" && attributes.stage === "recheck")).toBe(reported)
    expect(authorize).toHaveBeenCalledTimes(1)
    expect(clock.timers.size).toBe(0)
  })

  it.each([["throws", () => { throw new Error("private") }], ["does not end", () => new Promise<boolean>(() => undefined)]])("closes when the topic check %s", async (_name, answer) => {
    const { connect, clock, authorize } = world()
    const { socket, subscribe } = await connect(); await subscribe()
    authorize.mockImplementation(answer)
    await clock.advance(70_000)
    expect(socket.closedWith).toBe(4503)
    expect(socket.types).not.toContain("ended")
  })

  it("checks when the caller's authority lapses, and sends nothing between the two", async () => {
    const { connect, clock, signal } = world()
    const renewed = await connect(callers({ expiresAt: START + 5_020 }, { expiresAt: START + 100_000 }))
    const ended = await connect(callers({ id: "u2", expiresAt: START + 5_020 }, new UnauthorizedError()))
    await renewed.subscribe(); await ended.subscribe()
    await clock.advance(5_000); expect(renewed.resolve).toHaveBeenCalledTimes(1)
    await signal(); await clock.advance(50)
    expect(renewed.resolve).toHaveBeenCalledTimes(2)
    expect(renewed.socket.last()).toMatchObject({ type: "signal" })
    expect(ended.socket).toMatchObject({ closedWith: 4401 }); expect(ended.socket.types).toEqual(["ready", "subscribed"])
    const quiet = await connect(callers({ id: "u3", expiresAt: clock.time + 2_000 }, new UnauthorizedError()))
    await clock.advance(3_000)
    expect(quiet.socket.closedWith).toBe(4401)
  })

  it("answers a message that arrives after the authority lapsed only after a check", async () => {
    const { connect, clock } = world()
    const { socket, send, resolve } = await connect(callers({ expiresAt: START + 500 }, new UnauthorizedError()))
    await clock.advance(500)
    await Promise.all([send({ type: "ping" }), send({ type: "subscribe", sub: "a", topic: "orders.all", params: {} })])
    expect(resolve).toHaveBeenCalledTimes(2)
    expect(socket).toMatchObject({ closedWith: 4401 }); expect(socket.types).toEqual(["ready"])
  })

  it("counts a delegation's expiry", async () => {
    const { hub } = world()
    const context = contextOf({ expiresAt: START + 9_000 })
    const authority = { ...context.authority, grant: { ...context.authority.grant, delegationChain: [{ expiresAt: new Date(START).toISOString() }] } }
    await expect(hub.admit(async () => ({ ...context, authority }) as never)).rejects.toBeInstanceOf(UnauthorizedError)
    const unreadable = { ...context.authority, grant: { ...context.authority.grant, expiresAt: "soon" } }
    await expect(hub.admit(async () => ({ ...context, authority: unreadable }))).rejects.toBeInstanceOf(UnauthorizedError)
  })

  it("runs no more checks at once than allowed, each once, and closes what waited too long", async () => {
    const { connect, clock } = world({ timings: { checkConcurrency: 2, recheckMs: 5_000, checkTimeoutMs: 4_000 } })
    let running = 0; let most = 0
    const gates: (() => void)[] = []
    const connections = []
    for (let index = 0; index < 6; index++) {
      let first = true
      connections.push(await connect(async () => {
        if (first) { first = false; return contextOf({ id: `u${index}` }) }
        most = Math.max(most, ++running)
        await new Promise<void>((resolve) => { gates.push(resolve) })
        running--
        return contextOf({ id: `u${index}` })
      }))
    }
    await clock.advance(5_000)
    expect(running).toBe(2)
    gates.shift()!(); await settle(); expect(running).toBe(2)
    gates.shift()!(); gates.shift()!(); await settle(); expect(running).toBe(2)
    expect(connections.every(({ socket }) => socket.closedWith === undefined)).toBe(true)
    expect(most).toBe(2)
    // The checks under way hang now: each is closed at its limit, and the last one because its turn came too late.
    await clock.advance(4_000); await clock.advance(4_000)
    expect(connections.map(({ socket }) => socket.closedWith)).toEqual([undefined, undefined, undefined, 4503, 4503, 4503])
  })

  it("revokes by principal, subject, session and scope, in one scope only", async () => {
    for (const [target, ended] of [
      [{ principalId: "u1" }, [true, false, true, false]], [{ principalId: "boss" }, [false, false, true, false]], [{ sessionId: "login-2" }, [false, true, false, false]], [{ everyone: true }, [true, true, true, false]],
    ] as const) {
      const { hub, connect, signal, clock } = world()
      const connections = [await connect({ session: "login-1" }), await connect({ id: "u2", session: "login-2" }), await connect({ subject: "boss", session: "login-3" }), await connect({ tenant: "t2", session: "login-2" })]
      await connections[0]!.subscribe(); await signal()
      await hub.revoke({ scopeId: scopeOf(), ...target } as never)
      expect(connections.map(({ socket }) => socket.closedWith === 4401)).toEqual(ended)
      await clock.advance(50)
      expect(connections[0]!.socket.types.includes("signal")).toBe(!ended[0])
    }
  })

  it("revokes on every process at once", async () => {
    const bus = createInMemoryLiveBus()
    const here = world({ bus }); const there = world({ bus })
    const far = await there.connect()
    await here.hub.revoke({ scopeId: scopeOf(), principalId: "u1" })
    expect(far.socket.closedWith).toBe(4401)
  })

  it("ends its own connections and says so when the bus cannot tell the others", async () => {
    const inner = createInMemoryLiveBus()
    const { hub, connect, events } = world({ bus: { subscribe: inner.subscribe.bind(inner), publish: () => Promise.reject(new Error("down")) } })
    const { socket } = await connect()
    await expect(hub.revoke({ scopeId: scopeOf(), principalId: "u1" })).rejects.toThrow("down")
    expect(socket.closedWith).toBe(4401)
    expect(events.at(-1)).toMatchObject({ name: "live.revoke.failed", severity: "error" })
    const before = events.length
    await expect(hub.revoke({ scopeId: scopeOf() } as never)).rejects.toMatchObject({ code: "CONFIGURATION_ERROR" })
    expect(events).toHaveLength(before)
  })

  it("applies a revocation of a new session that arrives while a check resolves it", async () => {
    const { hub, connect, clock } = world()
    const answer = deferred<RequestContext>()
    let turn = 0
    const { socket } = await connect(() => (turn++ === 0 ? Promise.resolve(contextOf({ session: "old" })) : answer.promise))
    await clock.advance(60_000)
    await hub.revoke({ scopeId: scopeOf(), sessionId: "new" })
    expect(socket.closedWith).toBeUndefined()
    answer.resolve(contextOf({ session: "new" })); await settle()
    expect(socket.closedWith).toBe(4401)
  })

  it("cannot be revoked by an application message on a bus that does not check", async () => {
    let listener!: Parameters<LiveBus["subscribe"]>[0]
    const { connect, clock } = world({ bus: { publish: async () => undefined, subscribe: async (given) => { listener = given; return async () => undefined } } })
    const { socket } = await connect()
    listener(scopeOf(), [{ topic: "everyone", kind: "xonava.live.revoke" }, { topic: "gap", kind: "xonava.live.gap" }]); await clock.advance(50)
    expect(socket.closedWith).toBeUndefined(); expect(socket.types).toEqual(["ready"])
  })
})

describe("gaps, restoring and closing", () => {
  it("tells every client once when the bus may have lost messages, instead of the signals that waited", async () => {
    let listener!: Parameters<LiveBus["subscribe"]>[0]
    const { connect, clock, hub, events } = world({ bus: { publish: async () => undefined, subscribe: async (given) => { listener = given; return async () => undefined } } })
    const first = await connect(); await first.subscribe(); const second = await connect({ tenant: "t2" })
    const pending = await hub.admit(async () => contextOf())
    listener(scopeOf(), [{ topic: "orders?id=o1", kind: "changed" }])
    const gap = liveGapBatch(); listener(gap.scopeId, gap.messages); listener(gap.scopeId, gap.messages)
    listener(scopeOf(), [{ topic: "orders?id=o1", kind: "changed" }])
    await clock.advance(50)
    expect(first.socket.frames.slice(2)).toEqual([{ type: "gap" }]); expect(second.socket.frames.slice(1)).toEqual([{ type: "gap" }])
    expect(events.filter(({ name }) => name === "live.bus.gap")).toMatchObject([{ severity: "warn" }, { severity: "warn" }])
    listener(scopeOf(), [{ topic: "orders?id=o1", kind: "changed" }]); await clock.advance(50)
    expect(first.socket.last()).toMatchObject({ type: "signal" })
    pending.release()
  })

  it("checks every connection after a gap, because a revocation may have been lost", async () => {
    let listener!: Parameters<LiveBus["subscribe"]>[0]
    const { connect, clock } = world({ bus: { publish: async () => undefined, subscribe: async (given) => { listener = given; return async () => undefined } } })
    let signedIn = true
    const { socket } = await connect(async () => { if (!signedIn) throw new UnauthorizedError(); return contextOf() })
    signedIn = false
    const gap = liveGapBatch(); listener(gap.scopeId, gap.messages)
    await clock.advance(1_000)
    expect(socket.closedWith).toBe(4401)
  })

  it("closes a connection whose check waits for its turn too long", async () => {
    const { connect, clock } = world({ timings: { checkConcurrency: 1, recheckMs: 5_000, checkTimeoutMs: 5_000 } })
    const connections = []
    for (let index = 0; index < 3; index++) {
      let first = true
      connections.push(await connect(() => { if (first) { first = false; return Promise.resolve(contextOf({ id: `u${index}` })) } return new Promise(() => undefined) }))
    }
    await clock.advance(9_000); expect(connections.map(({ socket }) => socket.closedWith)).toEqual([undefined, undefined, undefined])
    await clock.advance(1_000); expect(connections.map(({ socket }) => socket.closedWith)).toEqual([4503, 4503, 4503])
    expect(connections[2]!.resolve).toHaveBeenCalledTimes(1)
  })

  it("does not count the signals of an ended subscription as held", async () => {
    const { connect, clock, bus } = world()
    const { socket, subscribe, send } = await connect(); await subscribe(); await subscribe("b", "o2")
    const many = (id: string) => Array.from({ length: 200 }, (_, index) => ({ topic: `orders?id=${id}`, kind: "changed", id: String(index) }))
    await bus.publish(scopeOf(), many("o1")); await send({ type: "unsubscribe", sub: "a" }); await bus.publish(scopeOf(), many("o2"))
    await clock.advance(50)
    expect(socket.types).not.toContain("gap"); expect(socket.types.filter((type) => type === "signal")).toHaveLength(200)
  })

  it("tells a host when to wake it, and checks ahead when asked", async () => {
    const { hub, clock, connect } = world({ maintenance: "external" })
    expect(hub.nextMaintenanceAt()).toBeUndefined()
    const admission = await hub.admit(async () => contextOf()); expect(hub.nextMaintenanceAt()).toBe(START + 10_000)
    admission.release()
    const { resolve, socket } = await connect(); expect(hub.nextMaintenanceAt()).toBe(START + 60_000)
    await clock.advance(50_000)
    await hub.maintain(9_999); expect(resolve).toHaveBeenCalledTimes(1)
    await hub.maintain(10_000); expect(resolve).toHaveBeenCalledTimes(2)
    expect(hub.nextMaintenanceAt()).toBe(START + 90_000)
    socket.activity = START + 40_000; expect(hub.nextMaintenanceAt()).toBe(START + 110_000)
    await connect({ id: "u2", expiresAt: START + 55_000 }); expect(hub.nextMaintenanceAt()).toBe(START + 55_000)
  })

  const stateOf = async (caller: Caller = { session: "login-1" }) => {
    const { connect } = world(); const { socket, subscribe, send } = await connect(caller)
    await subscribe(); await subscribe("b", "o2"); await send({ type: "unsubscribe", sub: "b" })
    return socket.state!
  }

  it("persists plain JSON without a permission or a context", async () => {
    expect(await stateOf()).toEqual({ scopeId: scopeOf(), identity: ["human", "u1", "human", "u1"], sessionIds: ["login-1"], dueAt: START + 60_000, heardAt: START, subscriptions: [{ sub: "a", topic: "orders", params: { id: "o1" } }] })
  })

  it("checks a restored connection before anything is sent, and only when needed", async () => {
    const state = await stateOf()
    const { hub, authorize, signal, clock, metrics } = world({ maintenance: "external" })
    const socket = new FakeSocket(); const resolveContext = vi.fn(async () => contextOf({ session: "login-1" }))
    hub.restore({ state, resolveContext, connection: socket }); await settle()
    expect(resolveContext).not.toHaveBeenCalled(); expect(hub.connectionCount).toBe(1); expect(metrics).toContainEqual(["xonava.live.connections", 1, {}])
    await signal("o2"); await clock.advance(50); expect(resolveContext).not.toHaveBeenCalled()
    await signal(); await clock.advance(50)
    expect(resolveContext).toHaveBeenCalledTimes(1); expect(authorize).toHaveBeenCalledTimes(1)
    expect(socket.frames).toEqual([{ type: "signal", sub: "a", kind: "changed" }])
    expect(clock.timers.size).toBe(0)
  })

  it.each<[string, Caller | Error, boolean, string[], number | undefined]>([
    ["a lost topic permission", { session: "login-1" }, false, ["ended", "pong"], undefined], ["a caller signed out", new UnauthorizedError(), true, [], 4401], ["another caller", { id: "u2" }, true, [], 4401], ["a failing check", new Error("x"), true, [], 4503],
  ])("does not send a restored connection what waited, for %s", async (_name, answer, allowed, types, code) => {
    const state = await stateOf()
    const { hub, authorize, signal, clock } = world({ maintenance: "external" }); authorize.mockReturnValue(allowed)
    const socket = new FakeSocket()
    const handle = hub.restore({ state, connection: socket, resolveContext: async () => { if (answer instanceof Error) throw answer; return contextOf(answer) } })
    await signal(); await handle.receive('{"type":"ping"}'); await clock.advance(50)
    expect(socket.types).toEqual(types); expect(socket.closedWith).toBe(code)
  })

  it.each([{ why: "restored" }, { why: "expired" }])("sends nothing of a subscription that is still being checked: $why", async ({ why }) => {
    const { hub, authorize, signal, clock } = world({ maintenance: "external" })
    const socket = new FakeSocket()
    const state = await stateOf()
    let expiresAt = START + 1_000
    const resolveContext = async () => contextOf({ session: "login-1", expiresAt })
    if (why === "restored") hub.restore({ state, connection: socket, resolveContext })
    else {
      const handle = (await hub.admit(resolveContext)).open(socket)
      await handle.receive(JSON.stringify({ type: "subscribe", sub: "a", topic: "orders", params: state.subscriptions[0]!.params }))
      await clock.advance(1_000)
      expiresAt = START + 9e6
    }
    const before = socket.types.length
    const answer = deferred<boolean>(); authorize.mockReturnValue(answer.promise)
    await signal(); await clock.advance(50)
    // The caller is known again by now; whether this subscription is still allowed is not.
    await signal(); await clock.advance(50)
    expect(socket.types.slice(before)).toEqual([])
    answer.resolve(false); await settle(); await clock.advance(50)
    expect(socket.types.slice(before)).toEqual(["ended"])
  })

  it("revokes a restored connection that was not checked yet, and keeps its due time, its idle time and its limits", async () => {
    const state = await stateOf()
    const { hub, clock, connect } = world({ maintenance: "external", limits: { maxConnectionsPerPrincipal: 2 } })
    const restore = (given = state, socket = new FakeSocket()) => { const resolveContext = vi.fn(async () => contextOf({ session: "login-1" })); return { socket, resolveContext, handle: hub.restore({ state: given, resolveContext, connection: socket }) } }
    const first = restore(); await hub.revoke({ scopeId: scopeOf(), sessionId: "login-1" }); expect(first.socket.closedWith).toBe(4401); expect(first.resolveContext).not.toHaveBeenCalled()
    const second = restore(); restore({ ...state, dueAt: START + 9e9 })
    await expect(connect()).rejects.toBeInstanceOf(RateLimitError)
    await clock.advance(59_999); await hub.maintain(); expect(second.resolveContext).not.toHaveBeenCalled()
    await clock.advance(1); await hub.maintain(); expect(second.resolveContext).toHaveBeenCalledTimes(1)
    expect(second.socket.state!.dueAt).toBe(START + 120_000)
    await clock.advance(30_000); await hub.maintain(); expect(second.socket.closedWith).toBe(4408)
  })

  it("ends a restored subscription the application no longer declares", async () => {
    const state = await stateOf()
    const { hub } = world({ topics: [] })
    const socket = new FakeSocket(); hub.restore({ state, connection: socket, resolveContext: async () => contextOf() })
    expect(socket.frames).toEqual([{ type: "ended", sub: "a" }])
  })

  it("closes a restored connection when the bus is not available", async () => {
    const state = await stateOf()
    const { hub } = world({ bus: { publish: async () => undefined, subscribe: () => Promise.reject(new Error("down")) } })
    const socket = new FakeSocket(); hub.restore({ state, connection: socket, resolveContext: async () => contextOf() }); await settle()
    expect(socket.closedWith).toBe(4503)
  })

  it("does not keep what it cannot persist", async () => {
    const { hub, connect, signal, clock } = world()
    const { socket, subscribe } = await connect()
    socket.persistFails = true; await subscribe()
    expect(socket.last()).toEqual({ type: "refused", sub: "a", reason: "limit" })
    await signal(); await clock.advance(50); expect(socket.types).not.toContain("signal")
    socket.persistFails = false; await subscribe(); expect(socket.last()).toEqual({ type: "subscribed", sub: "a" })
    const refused = new FakeSocket(); refused.persistFails = true
    ;(await hub.admit(async () => contextOf())).open(refused)
    expect(refused).toMatchObject({ closedWith: 4503, frames: [] })
  })

  it("closes everything once, unsubscribes, leaves no timer and admits nobody", async () => {
    const inner = createInMemoryLiveBus(); const stop = vi.fn(async () => undefined)
    let listener!: Parameters<LiveBus["subscribe"]>[0]
    const { hub, connect, signal, clock, metrics } = world({ bus: { publish: inner.publish.bind(inner), subscribe: async (given) => { listener = given; await inner.subscribe(given); return stop } } })
    const { socket, subscribe, handle } = await connect(); await subscribe(); await signal()
    const admitted = await hub.admit(async () => contextOf())
    const late = deferred<RequestContext>(); const resolving = hub.admit(() => late.promise); await settle()
    await Promise.all([hub.close(), hub.close()])
    expect(socket).toMatchObject({ closedWith: 1001, reason: "shutdown", closes: 1 })
    expect(stop).toHaveBeenCalledTimes(1); expect(hub.connectionCount).toBe(0)
    handle.closed()
    expect(metrics.filter(([name]) => name === "xonava.live.connections.closed")).toEqual([["xonava.live.connections.closed", 1, { "xonava.outcome": "shutdown" }]])
    late.resolve(contextOf()); await expect(resolving).rejects.toBeInstanceOf(UnavailableError)
    const socket2 = new FakeSocket(); admitted.open(socket2); expect(socket2.closedWith).toBe(1001)
    await expect(connect()).rejects.toBeInstanceOf(UnavailableError)
    const restored = new FakeSocket(); hub.restore({ state: await stateOf(), connection: restored, resolveContext: async () => contextOf() }); expect(restored.closedWith).toBe(1001)
    listener(scopeOf(), [{ topic: "orders?id=o1", kind: "changed" }])
    expect(clock.timers.size).toBe(0)
  })

  it("closes without a bus subscription, and reports one that does not end", async () => {
    await expect(world().hub.close()).resolves.toBeUndefined()
    const { hub, connect, events } = world({ bus: { publish: async () => undefined, subscribe: async () => () => Promise.reject(new Error("stuck")) } })
    await connect(); await hub.close()
    expect(events.at(-1)).toMatchObject({ name: "live.bus.unsubscribe_failed", severity: "warn" })
  })

  it("keeps ids, topics parameters and errors out of telemetry", async () => {
    const { hub, connect, events, metrics, authorize } = world()
    const { subscribe } = await connect({ id: "person-7", session: "login-7" }); await subscribe("a", "order-7")
    authorize.mockRejectedValueOnce(new Error("order-7")); await subscribe("b", "order-7"); await hub.close()
    expect(JSON.stringify([events, metrics])).not.toMatch(/person-7|login-7|order-7/)
  })

  it("leaves no timer when the last connection closes, and sweeps only by itself when asked to", async () => {
    const { connect, clock, signal } = world()
    const { handle, subscribe } = await connect(); await subscribe(); await signal()
    expect(clock.timers.size).toBe(2)
    handle.closed(); expect(clock.timers.size).toBe(0)
    const external = world({ maintenance: "external" }); await external.connect(); expect(external.clock.timers.size).toBe(0)
  })
})
