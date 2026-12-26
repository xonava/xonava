import { createServer, type Server } from "node:http"
import { connect as connectTcp, type AddressInfo } from "node:net"
import { afterEach, describe, expect, it, vi } from "vitest"
import WebSocket from "ws"
import { UnauthorizedError, encodeExecutionScopeId, type RequestContext } from "@xonava/core/domain"
import { createShutdownCoordinator } from "@xonava/core/execution"
import { createInMemoryLiveBus, createLiveHub, defineLiveTopic, liveId, liveTopicKey, type LiveHubOptions } from "@xonava/core/live"
import { registerHttpServer } from "../../node"
import { createNodeLiveEndpoint, type NodeLiveOptions } from ".."

const ORIGIN = "https://app.example.com"
const scope = { kind: "tenant" as const, tenantId: "t1" }
const scopeId = encodeExecutionScopeId(scope)
const principal = (id: string) => ({ id, kind: "human" as const, authentication: { kind: "authenticated" as const, method: "test", authenticatedAt: "2026-01-01T00:00:00.000Z" } })
const contextOf = (id: string) => ({ identity: { actor: principal(id), subject: principal(id) }, scope, scopeId, authority: { grant: { delegationChain: [] } } }) as unknown as RequestContext

const cleanups: (() => unknown)[] = []
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup() })

async function world(options: { hub?: Partial<LiveHubOptions>; endpoint?: Partial<NodeLiveOptions>; prepare?: (server: Server) => void } = {}) {
  const orders = defineLiveTopic({ name: "orders", params: { id: liveId }, authorize: (_context, { id }) => id !== "secret" })
  const bus = createInMemoryLiveBus()
  const hub = createLiveHub({ bus, topics: [orders], ...options.hub })
  const reported: unknown[] = []
  const requests: Request[] = []
  const endpoint = createNodeLiveEndpoint({
    hub, path: "/live", origin: "https://api.example.com", allowedOrigins: [ORIGIN], closeTimeoutMs: 300, reportError: (error) => { reported.push(error) },
    resolveContext: async (request) => { requests.push(request); const user = /user=(\w+)/.exec(request.headers.get("cookie") ?? "")?.[1]; if (!user) throw new UnauthorizedError(); return contextOf(user) },
    ...options.endpoint,
  })
  const server = createServer((_request, response) => { response.end("ok") })
  options.prepare?.(server)
  endpoint.attach(server)
  await new Promise<void>((resolve) => { server.listen(0, "127.0.0.1", resolve) })
  const { port } = server.address() as AddressInfo
  cleanups.push(async () => { await endpoint.close(); server.closeAllConnections(); server.close() })
  const open = async (given: { user?: string; origin?: string | undefined; path?: string; protocols?: string[]; ws?: WebSocket.ClientOptions } = {}) => {
    const { user = "u1", path = "/live", protocols = ["xonava.live.v1"] } = given
    const ws = new WebSocket(`ws://127.0.0.1:${port}${path}`, protocols, { headers: user ? { cookie: `user=${user}` } : {}, ...("origin" in given ? (given.origin ? { origin: given.origin } : {}) : { origin: ORIGIN }), ...given.ws })
    const frames: Record<string, unknown>[] = []
    const result = { ws, frames, closed: undefined as number | undefined, status: undefined as number | undefined, body: "", headers: {} as Record<string, unknown> }
    ws.on("message", (data) => { frames.push(JSON.parse((data as Buffer).toString()) as Record<string, unknown>) })
    ws.on("close", (code) => { result.closed = code }); ws.on("error", () => undefined)
    await new Promise<void>((resolve) => {
      ws.on("open", () => resolve())
      ws.on("unexpected-response", (_request, response) => { result.status = response.statusCode; result.headers = response.headers; response.on("data", (chunk: Buffer) => { result.body += chunk.toString() }); response.on("end", () => { ws.terminate(); resolve() }) })
    })
    cleanups.push(() => ws.terminate())
    return result
  }
  const publish = (id: string) => bus.publish(scopeId, [{ topic: liveTopicKey(orders, { id }), kind: "changed", id }])
  return { hub, endpoint, server, port, open, publish, reported, requests, bus }
}
const send = (ws: WebSocket, frame: unknown) => ws.send(JSON.stringify(frame))

describe("live connections over ws", () => {
  it("authenticates, subscribes, signals and answers a ping", async () => {
    const { open, publish, requests } = await world()
    const { ws, frames } = await open()
    expect(ws.protocol).toBe("xonava.live.v1"); expect(ws.extensions).toBe("")
    expect(requests[0]!.url).toBe("https://api.example.com/live"); expect(requests[0]!.headers.get("cookie")).toBe("user=u1")
    send(ws, { type: "subscribe", sub: "a", topic: "orders", params: { id: "o1" } }); send(ws, { type: "subscribe", sub: "b", topic: "orders", params: { id: "secret" } }); send(ws, { type: "ping" })
    await expect.poll(() => frames).toHaveLength(4)
    expect(frames).toEqual([{ type: "ready", idleMs: 90_000 }, { type: "pong" }, { type: "subscribed", sub: "a" }, { type: "refused", sub: "b", reason: "denied" }].sort((a, b) => frames.findIndex(({ type }) => type === a.type) - frames.findIndex(({ type }) => type === b.type)))
    await publish("secret"); await publish("o1")
    await expect.poll(() => frames.at(-1)).toEqual({ type: "signal", sub: "a", kind: "changed", id: "o1" })
    expect(frames).toHaveLength(5)
  })

  it("refuses before the upgrade, without saying more than the code", async () => {
    const { open, reported, hub, requests } = await world({ endpoint: {} })
    expect(await open({ origin: "https://evil.example" })).toMatchObject({ status: 403 })
    expect(await open({ origin: undefined })).toMatchObject({ status: 403 })
    expect(await open({ path: "/live?token=x" })).toMatchObject({ status: 400 })
    expect(await open({ protocols: ["other"] })).toMatchObject({ status: 400 })
    expect(requests).toHaveLength(0)
    const unauthenticated = await open({ user: "" })
    expect(unauthenticated).toMatchObject({ status: 401, headers: { connection: "close", "content-type": "application/json; charset=utf-8" } })
    expect(JSON.parse(unauthenticated.body)).toMatchObject({ code: "UNAUTHORIZED" })
    expect(hub.connectionCount).toBe(0); expect(reported).toHaveLength(3)
  })

  it("answers an internal error with 500, and reports it only to the server", async () => {
    const { open, reported } = await world({ endpoint: { resolveContext: () => Promise.reject(new Error("db at 10.0.0.1")) } })
    const refused = await open()
    expect(refused.status).toBe(500); expect(refused.body).not.toContain("10.0.0.1"); expect(reported).toEqual([new Error("db at 10.0.0.1")])
  })

  it("admits a client without an origin only when told to", async () => {
    const { open } = await world({ endpoint: { allowMissingOrigin: true } })
    expect((await open({ origin: undefined })).status).toBeUndefined()
    expect(await open({ origin: "https://evil.example" })).toMatchObject({ status: 403 })
  })

  it("answers the limits with 429 and 503", async () => {
    const { open } = await world({ hub: { limits: { maxConnections: 2, maxConnectionsPerPrincipal: 1 } } })
    await open(); expect(await open()).toMatchObject({ status: 429 })
    await open({ user: "u2" }); expect(await open({ user: "u3" })).toMatchObject({ status: 503 })
  })

  it("answers another path with 404, or leaves it to another listener", async () => {
    const alone = await world(); expect(await alone.open({ path: "/other" })).toMatchObject({ status: 404 })
    const seen = vi.fn()
    const shared = await world({ prepare: (server) => { server.on("upgrade", (request, socket) => { if (request.url === "/other") { seen(); socket.end("HTTP/1.1 418 x\r\n\r\n") } }) } })
    expect(await shared.open({ path: "/other" })).toMatchObject({ status: 418 }); expect(seen).toHaveBeenCalledTimes(1)
  })

  it("gives the place back when the client leaves while it is being resolved, or its handshake is invalid", async () => {
    let answer!: (context: RequestContext) => void
    const { hub, port, open } = await world({ hub: { limits: { maxConnections: 1 } }, endpoint: { resolveContext: (() => { let turn = 0; return () => turn++ === 0 ? new Promise<RequestContext>((resolve) => { answer = resolve }) : Promise.resolve(contextOf("u1")) })() } })
    const request = (key: string) => `GET /live HTTP/1.1\r\nHost: x\r\nConnection: Upgrade\r\nUpgrade: websocket\r\nOrigin: ${ORIGIN}\r\nSec-WebSocket-Protocol: xonava.live.v1\r\nSec-WebSocket-Version: 13\r\nSec-WebSocket-Key: ${key}\r\n\r\n`
    const leaving = connectTcp(port, "127.0.0.1"); leaving.write(request("dGhlIHNhbXBsZSBub25jZQ=="))
    await expect.poll(() => typeof answer).toBe("function")
    leaving.resetAndDestroy(); await new Promise((resolve) => setTimeout(resolve, 50)); answer(contextOf("u1"))
    await new Promise((resolve) => setTimeout(resolve, 20))
    const invalid = connectTcp(port, "127.0.0.1"); let text = ""; invalid.on("data", (chunk) => { text += chunk.toString() }); invalid.write(request("short"))
    await expect.poll(() => text).toContain("400 Bad Request")
    expect(hub.connectionCount).toBe(0)
    expect((await open()).status).toBeUndefined()
  })

  it("closes for binary, for a message above the limit and for bytes that are not text", async () => {
    const { open, hub } = await world()
    const binary = await open(); binary.ws.send(Buffer.from('{"type":"ping"}')); await expect.poll(() => binary.closed).toBe(4400)
    const large = await open(); large.ws.send("x".repeat(4_097)); await expect.poll(() => large.closed).toBe(1009)
    const invalid = await open(); invalid.ws.send(Buffer.from([0xff, 0xfe]), { binary: false }); await expect.poll(() => invalid.closed).toBe(1007)
    await expect.poll(() => hub.connectionCount).toBe(0)
  })

  it("answers WebSocket pings, and ends a client that floods them", async () => {
    const { open, hub } = await world()
    const { ws } = await open(); const pong = vi.fn(); ws.on("pong", pong)
    ws.ping("x"); await expect.poll(() => pong.mock.calls.length).toBe(1)
    const flooding = await open({ user: "u2" }); for (let index = 0; index < 101; index++) flooding.ws.pong()
    await expect.poll(() => flooding.closed).toBe(1006)
    expect(hub.connectionCount).toBe(1)
  })

  it("counts control frames in windows of 10 seconds, 100 in each", async () => {
    let now = 50_000
    const clock = vi.spyOn(performance, "now").mockImplementation(() => now); cleanups.push(() => clock.mockRestore())
    const { open } = await world()
    const client = await open(); let pongs = 0; client.ws.on("pong", () => { pongs += 1 })
    const burst = (count: number) => { for (let index = 0; index < count; index += 1) client.ws.ping() }
    burst(100); await expect.poll(() => pongs).toBe(100)
    now += 10_000; burst(100); await expect.poll(() => pongs).toBe(200)
    now += 9_999; burst(1); await expect.poll(() => client.closed).toBe(1006); expect(pongs).toBe(200)
  })

  it("accepts the ends of the range of closeTimeoutMs, and only an absolute path", async () => {
    const { hub } = await world()
    const create = (given: Partial<NodeLiveOptions>) => () => createNodeLiveEndpoint({ hub, path: "/live", origin: "https://api.example.com", allowedOrigins: [ORIGIN], resolveContext: async () => contextOf("u1"), ...given })
    for (const closeTimeoutMs of [1, 600_000]) expect(create({ closeTimeoutMs })).not.toThrow()
    for (const closeTimeoutMs of [0, 600_001, 1.5]) expect(create({ closeTimeoutMs })).toThrow("closeTimeoutMs must be")
    for (const path of ["live", "a/live", "/live?x", "/live#x", undefined as never]) expect(create({ path })).toThrow("path must start with /")
  })

  it("closes a client that does not read, and frees what waited", async () => {
    const { open, hub, publish } = await world({ hub: { limits: { maxOutboundBytes: 1_024 }, timings: { coalesceMs: 0 } } })
    const { ws } = await open(); send(ws, { type: "subscribe", sub: "a", topic: "orders", params: { id: "o1" } }); await new Promise((resolve) => setTimeout(resolve, 50))
    ws.pause()
    for (let index = 0; index < 400 && hub.connectionCount > 0; index++) { for (let burst = 0; burst < 1_000; burst++) void publish("o1"); await new Promise((resolve) => setImmediate(resolve)) }
    expect(hub.connectionCount).toBe(0)
  })

  it("closes on revocation, and resolves again with the same headers at the recheck", async () => {
    const { open, hub, requests } = await world({ hub: { timings: { recheckMs: 1_000 } } })
    const { closed: _closed, ...first } = await open(); const result = first
    await expect.poll(() => requests.length, { timeout: 4_000 }).toBeGreaterThan(1)
    expect(requests[1]!.headers.get("cookie")).toBe("user=u1"); expect(requests[1]).not.toBe(requests[0])
    const code = new Promise<number>((resolve) => { result.ws.on("close", resolve) })
    await hub.revoke({ scopeId, principalId: "u1" }); expect(await code).toBe(4401)
  })

  it("closes with the shutdown, so the HTTP server can finish, and answers late clients with 503", async () => {
    const { open, endpoint, server, hub } = await world()
    const shutdown = createShutdownCoordinator({ drainTimeoutMs: 5_000 }); registerHttpServer(shutdown, server); endpoint.register(shutdown)
    const first = await open()
    const report = await shutdown.run()
    expect(report).toMatchObject({ clean: true, ok: true }); expect(first.closed).toBe(1001); expect(hub.connectionCount).toBe(0)
    const again = await world(); await again.endpoint.close(); expect(await again.open()).toMatchObject({ status: 503 })
  })

  it("destroys at the drain deadline what does not answer the close", async () => {
    const { open, endpoint } = await world({ endpoint: { closeTimeoutMs: 60_000 } })
    const { ws } = await open(); ws.pause()
    const shutdown = createShutdownCoordinator({ drainTimeoutMs: 100 }); endpoint.register(shutdown, "sockets")
    const report = await shutdown.run()
    expect(report.stages.find(({ stage }) => stage === "drain")).toMatchObject({ outcome: "timed_out", unfinished: ["sockets"] })
    await endpoint.close()
  })

  it("waits only the close time limit for a client that does not answer", async () => {
    const { open, endpoint } = await world()
    const { ws } = await open(); ws.pause()
    const started = performance.now(); await endpoint.close()
    expect(performance.now() - started).toBeGreaterThan(200)
  })

  it.each([[{ path: "live" }, "path must start"], [{ path: "/live?x" }, "path must start"], [{ path: 4 as never }, "path must start"], [{ closeTimeoutMs: 0 }, "closeTimeoutMs"], [{ closeTimeoutMs: 600_001 }, "closeTimeoutMs"], [{ closeTimeoutMs: 1.5 }, "closeTimeoutMs"], [{ origin: "https://a.example/x" }, "origin must be"], [{ allowedOrigins: ["*"] }, "exact origin"]])("refuses the options %o", async (endpoint, message) => {
    await expect(world({ endpoint })).rejects.toThrow(message)
  })
})
