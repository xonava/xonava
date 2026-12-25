import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { UnauthorizedError, encodeExecutionScopeId, type RequestContext } from "@xonava/core/domain"
import { defineLiveTopic, liveGapBatch, liveId, revokeLiveConnections, type LiveRevocation } from "@xonava/core/live"
import { createDurableLiveBus, createDurableLiveScope, createLiveUpgradeForwarder, type DurableLiveNamespace, type DurableLiveScopeOptions, type DurableLiveState, type DurableWebSocket } from ".."

/** The parts of the Workers runtime the adapter uses. Real hibernation is proven in packages/testing/integration/d1/liveDurableObject. */
class Socket implements DurableWebSocket {
  readyState = 1
  frames: { type: string }[] = []
  closes: (number | undefined)[] = []
  attachment: unknown = null
  tags: string[] | undefined
  answeredAt: Date | null = null
  send(text: string) { this.frames.push(JSON.parse(text) as { type: string }) }
  close(code?: number) { if (this.readyState === 3) throw new Error("closed"); this.closes.push(code); this.readyState = 2 }
  serializeAttachment(value: unknown) { if (JSON.stringify(value).length > 16_384) throw new Error("too large"); this.attachment = structuredClone(value) }
  deserializeAttachment() { return this.attachment }
}

const START = Date.parse("2026-01-01T00:00:00.000Z")
const scopeId = encodeExecutionScopeId({ kind: "tenant", tenantId: "t1" })
const orders = defineLiveTopic({ name: "orders", params: { id: liveId }, authorize: () => true })
const contextOf = (id: string, tenantId: string) => {
  const scope = { kind: "tenant" as const, tenantId }
  const principal = { id, kind: "human" as const, authentication: { kind: "authenticated" as const, method: "test", authenticatedAt: "2026-01-01T00:00:00.000Z" } }
  return { identity: { actor: principal, subject: principal }, scope, scopeId: encodeExecutionScopeId(scope), authority: { grant: { delegationChain: [] } } } as unknown as RequestContext
}
const pairs: Socket[] = []
class ResponseWith { readonly status: number; readonly headers: Headers; constructor(readonly body: unknown, init: ResponseInit) { this.status = init.status!; this.headers = new Headers(init.headers) } }

beforeEach(() => {
  vi.useFakeTimers({ now: START, toFake: ["setTimeout", "clearTimeout", "Date"] })
  vi.stubGlobal("WebSocketPair", class { 0 = {}; 1 = new Socket(); constructor() { pairs.push(this[1]) } })
  vi.stubGlobal("WebSocketRequestResponsePair", class { constructor(readonly request: string, readonly response: string) {} })
})
afterEach(() => { pairs.length = 0; vi.unstubAllGlobals(); vi.useRealTimers() })

function world(options: Partial<DurableLiveScopeOptions> = {}, sockets: Socket[] = [], name = scopeId) {
  let alarm: number | null = null
  let auto: unknown
  const setAlarm = vi.fn(async (at: number) => { alarm = at })
  const ctx = {
    id: { equals: (other: unknown) => other === `id:${name}` }, storage: { getAlarm: async () => alarm, setAlarm },
    acceptWebSocket: (socket: Socket, tags?: string[]) => { socket.tags = tags; sockets.push(socket) },
    getWebSockets: (tag?: string) => sockets.filter(({ tags }) => tag === undefined || tags?.includes(tag)),
    setWebSocketAutoResponse: (pair: unknown) => { auto = pair }, getWebSocketAutoResponseTimestamp: (socket: Socket) => socket.answeredAt,
  } as unknown as DurableLiveState
  const signedOut = new Set<string>()
  const resolveContext = vi.fn(async (request: Request) => { const [, user, tenant] = /user=(\w+)\.(\w+)/.exec(request.headers.get("cookie") ?? "") ?? []; if (!user || signedOut.has(user)) throw new UnauthorizedError(); return contextOf(user, tenant!) })
  const namespace: DurableLiveNamespace = { idFromName: (given) => `id:${given}`, get: () => { throw new Error("not used") } }
  const live = createDurableLiveScope({ ctx, namespace, topics: [orders], allowedOrigins: ["https://app.example.com"], resolveContext, ...options })
  const open = async (user = "u1.t1", headers: Record<string, string> = {}, url = "https://api.example.com/live") => {
    const Original = globalThis.Response
    // Node refuses to build a 101; the runtime does not.
    vi.stubGlobal("Response", new Proxy(Original, { construct: (target, args: [BodyInit, ResponseInit]) => (args[1]?.status === 101 ? new ResponseWith(...args) : Reflect.construct(target, args) as object) }))
    const response = await live.fetch(new Request(url, { headers: { upgrade: "websocket", origin: "https://app.example.com", "sec-websocket-protocol": "xonava.live.v1", cookie: `user=${user}`, ...headers } }))
    vi.stubGlobal("Response", Original)
    return { response, socket: pairs.at(-1)! }
  }
  const subscribe = (socket: Socket, id = "o1", sub = "a") => live.webSocketMessage(socket, JSON.stringify({ type: "subscribe", sub, topic: "orders", params: { id } }))
  return { live, open, subscribe, resolveContext, signedOut, setAlarm, sockets, auto: () => auto, alarm: () => alarm, fired: () => { alarm = null } }
}
const signal = { topic: "orders?id=o1", kind: "changed" }

describe("live scope in a Durable Object", () => {
  it("opens with the protocol, tagged and persisted, answers pings without waking, and sets its alarm", async () => {
    const { open, sockets, auto, alarm, live, subscribe } = world()
    const { response, socket } = await open("u1.t1", { "cf-connecting-ip": "192.0.2.1", "user-agent": "x" })
    expect(response.status).toBe(101); expect(response.headers.get("sec-websocket-protocol")).toBe("xonava.live.v1")
    expect(sockets[0]!.tags).toEqual(["xonava.live"]); expect(auto()).toEqual({ request: '{"type":"ping"}', response: '{"type":"pong"}' })
    expect(socket.attachment).toMatchObject({ v: 1, url: "https://api.example.com/live", headers: [["cookie", "user=u1.t1"], ["cf-connecting-ip", "192.0.2.1"]], state: { scopeId, subscriptions: [] } })
    expect(alarm()).toBe(START + 60_000)
    await subscribe(socket); await live.publishLive(scopeId, [signal]); await vi.advanceTimersByTimeAsync(50)
    expect(socket.frames.map(({ type }) => type)).toEqual(["ready", "subscribed", "signal"])
    expect(socket.attachment).toMatchObject({ state: { subscriptions: [{ sub: "a", topic: "orders", params: { id: "o1" } }] } })
  })

  it("refuses the wrong origin, a caller nobody knows, another scope and headers that are too large, and keeps no place", async () => {
    const { open, resolveContext, sockets, alarm } = world({ limits: { maxConnections: 1 } })
    expect((await open("u1.t1", { origin: "https://evil.example" })).response.status).toBe(403); expect(resolveContext).not.toHaveBeenCalled()
    expect((await open("u1.t1", { cookie: `user=u1.t1; x=${"x".repeat(8_192)}` })).response.status).toBe(400); expect(resolveContext).not.toHaveBeenCalled()
    expect((await open("")).response.status).toBe(401)
    expect((await open("u1.t2")).response.status).toBe(403)
    expect(sockets).toEqual([]); expect(alarm()).toBeNull()
    expect((await open()).response.status).toBe(101); expect((await open("u2.t1")).response.status).toBe(503)
  })

  it("keeps the headers it is told to", async () => {
    const { open } = world({ keepHeaders: ["cookie", "x-app"] })
    expect((await open("u1.t1", { "x-app": "1", authorization: "x" })).socket.attachment).toMatchObject({ headers: [["cookie", "user=u1.t1"], ["x-app", "1"]] })
  })

  it("takes its sockets back after it lost its memory, and checks before it sends", async () => {
    const first = world(); const { socket } = await first.open(); await first.subscribe(socket); const { socket: gone } = await first.open("u2.t1"); await first.subscribe(gone)
    const foreign = new Socket(); foreign.tags = ["app"]; const closing = new Socket(); closing.tags = ["xonava.live"]; closing.readyState = 2; const unreadable = new Socket(); unreadable.tags = ["xonava.live"]; const old = new Socket(); old.tags = ["xonava.live"]; old.attachment = { v: 0 }
    const second = world({}, [socket, gone, foreign, closing, unreadable, old]); second.signedOut.add("u2")
    expect(second.resolveContext).not.toHaveBeenCalled()
    expect([foreign.closes, closing.closes, unreadable.closes, old.closes]).toEqual([[], [], [4503], [4503]])
    await second.live.publishLive(scopeId, [signal]); await vi.advanceTimersByTimeAsync(50)
    expect(second.resolveContext).toHaveBeenCalledTimes(2); expect(second.resolveContext.mock.calls[0]![0].headers.get("cookie")).toBe("user=u1.t1"); expect(second.resolveContext.mock.calls[0]![0].url).toBe("https://api.example.com/live")
    expect(socket.frames.at(-1)!.type).toBe("signal"); expect(gone.closes).toEqual([4401]); expect(gone.frames.map(({ type }) => type)).toEqual(["ready", "subscribed"])
    await second.subscribe(socket, "o2", "b"); expect(socket.frames.at(-1)!.type).toBe("subscribed")
  })

  it("runs the checks that are due soon from its alarm, sets the next one, and none without sockets", async () => {
    const { live, open, alarm, fired, resolveContext, signedOut, setAlarm } = world()
    const { socket } = await open(); vi.setSystemTime(START + 14_000); const { socket: later } = await open("u2.t1")
    expect(setAlarm).toHaveBeenCalledTimes(1)
    vi.setSystemTime(START + 60_000); fired(); socket.answeredAt = later.answeredAt = new Date(START + 59_000)
    await live.alarm(); expect(resolveContext).toHaveBeenCalledTimes(4); expect(alarm()).toBe(START + 120_000)
    signedOut.add("u1").add("u2"); vi.setSystemTime(START + 120_000); fired(); await live.alarm()
    expect([socket.closes, later.closes]).toEqual([[4401], [4401]]); expect(alarm()).toBeNull()
  })

  it("moves its alarm forward for an earlier need, never within a second, and closes what is idle", async () => {
    const { live, open, alarm, fired } = world({ limits: { idleMs: 1_000 } })
    const { socket } = await open(); expect(alarm()).toBe(START + 1_000)
    vi.setSystemTime(START + 500); await live.webSocketMessage(socket, '{"type":"unsubscribe","sub":"x"}'); expect(alarm()).toBe(START + 1_000)
    fired(); vi.setSystemTime(START + 1_400); await live.alarm(); expect(alarm()).toBe(START + 2_400)
    fired(); vi.setSystemTime(START + 2_400); await live.alarm(); expect(socket.closes).toEqual([4408])
  })

  it("revokes, and closes for what is not a text message", async () => {
    const { live, open } = world()
    const { socket } = await open(); const { socket: other } = await open("u2.t1")
    await live.revokeLive({ scopeId, principalId: "u1" }); expect(socket.closes).toEqual([4401]); expect(other.closes).toEqual([])
    await live.webSocketMessage(other, new ArrayBuffer(2)); expect(other.closes).toEqual([4400])
    await live.webSocketMessage(other, '{"type":"ping"}'); expect(other.frames).toHaveLength(1)
    await expect(live.publishLive(scopeId, [{ topic: "everyone", kind: "xonava.live.revoke" }])).rejects.toMatchObject({ code: "VALIDATION_ERROR" })
  })

  it("forgets a closed or failed socket and completes the close", async () => {
    const { live, open } = world({ limits: { maxConnections: 1 } })
    for (const [code, answered] of [[1000, 1000], [4000, 4000], [1005, 1000], [1006, 1000]] as const) { const { socket } = await open(); await live.webSocketClose(socket, code); expect(socket.closes).toEqual([answered]) }
    const { socket } = await open(); socket.readyState = 3; await expect(live.webSocketClose(socket, 1000)).resolves.toBeUndefined()
    const failing = await open(); await live.webSocketError(failing.socket); expect(failing.socket.closes).toEqual([])
    expect((await open()).response.status).toBe(101)
    await expect(live.webSocketError(new Socket())).resolves.toBeUndefined()
  })

  it("needs the Workers runtime", () => {
    vi.stubGlobal("WebSocketRequestResponsePair", undefined); expect(() => world()).toThrow("no WebSocketPair")
    vi.unstubAllGlobals(); vi.stubGlobal("WebSocketRequestResponsePair", class {}); expect(() => world()).toThrow("no WebSocketPair")
  })
})

describe("the Worker's side", () => {
  function binding() {
    const stub = { fetch: vi.fn(async () => new Response("object")), publishLive: vi.fn(async () => undefined), revokeLive: vi.fn(async (_target: LiveRevocation) => undefined) }
    const get = vi.fn((_id: never) => stub)
    return { stub, get, namespace: { idFromName: (name: string) => `id:${name}`, get } }
  }

  it("publishes and revokes in the object of the scope", async () => {
    const { stub, get, namespace } = binding(); const bus = createDurableLiveBus({ namespace })
    await bus.publish(scopeId, [signal]); expect(get).toHaveBeenCalledWith(`id:${scopeId}`); expect(stub.publishLive).toHaveBeenCalledWith(scopeId, [signal]); expect(stub.revokeLive).not.toHaveBeenCalled()
    await revokeLiveConnections(bus, { scopeId, sessionId: "login-1" }); expect(stub.revokeLive).toHaveBeenCalledWith({ scopeId, sessionId: "login-1" }); expect(stub.publishLive).toHaveBeenCalledTimes(1)
    const gap = liveGapBatch(); await bus.publish(gap.scopeId, gap.messages); await bus.publish(scopeId, []); expect(get).toHaveBeenCalledTimes(2)
    await expect(bus.publish(scopeId, [{ topic: "session", kind: "xonava.live.revoke", id: "login-1" }])).rejects.toMatchObject({ code: "VALIDATION_ERROR" })
    await expect(bus.publish(scopeId, [signal], { signal: AbortSignal.abort() })).rejects.toMatchObject({ code: "CANCELLED" })
    await expect(bus.subscribe(() => undefined)).rejects.toThrow("cannot be subscribed to"); expect(get).toHaveBeenCalledTimes(2)
    stub.publishLive.mockRejectedValueOnce(new Error("overloaded")); await expect(bus.publish(scopeId, [signal])).rejects.toThrow("overloaded")
  })

  it("forwards only what the policy and the resolver admit, to the object of the caller's scope", async () => {
    const { stub, get, namespace } = binding(); const reportError = vi.fn()
    const resolveContext = vi.fn(async () => contextOf("u1", "t1"))
    const forward = createLiveUpgradeForwarder({ namespace, allowedOrigins: ["https://app.example.com"], resolveContext, reportError })
    const request = (origin: string) => new Request("https://api.example.com/live", { headers: { upgrade: "websocket", origin, "sec-websocket-protocol": "xonava.live.v1" } })
    expect((await forward(request("https://evil.example"))).status).toBe(403); expect(resolveContext).not.toHaveBeenCalled()
    resolveContext.mockRejectedValueOnce(new UnauthorizedError()); expect((await forward(request("https://app.example.com"))).status).toBe(401); expect(get).not.toHaveBeenCalled()
    const good = request("https://app.example.com"); expect(await (await forward(good)).text()).toBe("object"); expect(stub.fetch).toHaveBeenCalledWith(good); expect(get).toHaveBeenCalledWith(`id:${scopeId}`)
    stub.fetch.mockRejectedValueOnce(new Error("private")); const failed = await forward(good); expect(failed.status).toBe(500); expect(await failed.text()).not.toContain("private"); expect(reportError).toHaveBeenCalledTimes(3)
    expect(() => createLiveUpgradeForwarder({ namespace, allowedOrigins: ["*"], resolveContext })).toThrow("exact origin")
  })
})
