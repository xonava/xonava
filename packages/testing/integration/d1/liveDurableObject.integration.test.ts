import { build } from "esbuild"
import { convertV4MiniflareOptions, Miniflare } from "miniflare"
import { fileURLToPath } from "node:url"
import { afterAll, beforeAll, describe, expect, it } from "vitest"

const WORKER = `
import { DurableObject } from "cloudflare:workers"
import { createDurableLiveBus, createDurableLiveScope, createLiveUpgradeForwarder } from "@xonava/adapters/live-cloudflare"
import { defineLiveTopic, liveId, liveTopicKey, revokeLiveConnections } from "@xonava/core/live"
import { encodeExecutionScopeId, UnauthorizedError } from "@xonava/core/domain"

// Shared by the Worker and the objects of this isolate, and not lost when an object is evicted: it stands for the application's database.
const signedOut = new Set(), denied = new Set()
let resolutions = 0
const orders = defineLiveTopic({ name: "orders", params: { id: liveId }, authorize: (_context, { id }) => !denied.has(id) })
const principal = (id) => ({ id, kind: "human", authentication: { kind: "authenticated", method: "test", authenticatedAt: "2026-01-01T00:00:00.000Z" } })
const contextFor = (user, tenantId) => {
  const scope = { kind: "tenant", tenantId }
  return { identity: { actor: principal(user), subject: principal(user) }, scope, scopeId: encodeExecutionScopeId(scope), authority: { grant: { delegationChain: [] } } }
}
const policy = {
  allowedOrigins: ["https://app.example.com"],
  async resolveContext(request) {
    resolutions++
    const [user, tenant] = (/user=(\\w+)\\.(\\w+)/.exec(request.headers.get("cookie") ?? "") ?? []).slice(1)
    if (!user || signedOut.has(user)) throw new UnauthorizedError()
    return contextFor(user, tenant)
  },
}
export class LiveScope extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env)
    this.instance = crypto.randomUUID()
    this.live = createDurableLiveScope({ ctx, namespace: env.LIVE, topics: [orders], ...policy, timings: { recheckMs: env.RECHECK_MS }, limits: { maxInboundBytes: 512, idleMs: 60000 } })
  }
  fetch(request) { return this.live.fetch(request) }
  webSocketMessage(socket, message) { return this.live.webSocketMessage(socket, message) }
  webSocketClose(socket, code) { return this.live.webSocketClose(socket, code) }
  webSocketError(socket) { return this.live.webSocketError(socket) }
  alarm() { return this.live.alarm() }
  publishLive(scopeId, messages) { return this.live.publishLive(scopeId, messages) }
  revokeLive(target) { return this.live.revokeLive(target) }
  inspect() { return { instance: this.instance, sockets: this.ctx.getWebSockets().filter(({ readyState }) => readyState === 1).length } }
}
export default {
  async fetch(request, env) {
    const forward = createLiveUpgradeForwarder({ namespace: env.LIVE, ...policy })
    const bus = createDurableLiveBus({ namespace: env.LIVE })
    const url = new URL(request.url)
    const scopeId = encodeExecutionScopeId({ kind: "tenant", tenantId: url.searchParams.get("tenant") ?? "t1" })
    const object = env.LIVE.get(env.LIVE.idFromName(scopeId))
    switch (url.pathname) {
      case "/live": return forward(request)
      // What a Worker without the forwarder would do: the object must not trust it.
      case "/direct": { const inner = new URL(request.url); inner.search = ""; return object.fetch(new Request(inner, request)) }
      case "/publish": await bus.publish(scopeId, [{ topic: liveTopicKey(orders, { id: url.searchParams.get("id") }), kind: "changed" }]); return new Response("ok")
      case "/revoke": await revokeLiveConnections(bus, { scopeId, principalId: url.searchParams.get("user") }); return new Response("ok")
      case "/forge": { try { await object.publishLive(scopeId, [{ topic: "everyone", kind: "xonava.live.revoke" }]); return new Response("accepted") } catch (error) { return new Response("refused: " + error.message) } }
      case "/sign-out": signedOut.add(url.searchParams.get("user")); return new Response("ok")
      case "/deny": denied.add(url.searchParams.get("id")); return new Response("ok")
      case "/inspect": return Response.json({ ...await object.inspect(), resolutions })
      case "/subscribe": return bus.subscribe(() => undefined).then(() => new Response("accepted"), (error) => new Response(error.code))
    }
    return new Response("not found", { status: 404 })
  },
}
`

/** The Durable Object adapter inside workerd, with real hibernation: the object is evicted after 10 seconds without work. */
describe("live connections in a Durable Object", () => {
  let script: string
  const workers: Miniflare[] = []
  const start = (recheckMs: number): Miniflare => {
    const worker = new Miniflare(convertV4MiniflareOptions({ modules: true, script, compatibilityDate: "2026-05-01", bindings: { RECHECK_MS: recheckMs }, durableObjects: { LIVE: { className: "LiveScope", useSQLite: true } } }))
    workers.push(worker)
    return worker
  }
  let worker: Miniflare
  beforeAll(async () => {
    const bundled = await build({ stdin: { contents: WORKER, resolveDir: fileURLToPath(new URL("../..", import.meta.url)), loader: "js" }, bundle: true, format: "esm", platform: "neutral", external: ["cloudflare:workers"], mainFields: ["module", "main"], conditions: ["workerd", "import"], write: false })
    script = bundled.outputFiles[0]!.text
    worker = start(60_000)
  })
  afterAll(async () => { for (const each of workers) await each.dispose() })

  // A close from an RPC call or an alarm is sent at once, but this local runtime ends the TCP connection only when the object goes idle,
  // about 10 seconds later, and only then does the client report it. A class of ten lines without this adapter does the same.
  const CLOSED_MS = 20_000
  const call = async (path: string, on = worker) => (await on.dispatchFetch(`https://api.example.com${path}`)).text()
  const inspect = async (query = "", on = worker) => JSON.parse(await call(`/inspect${query}`, on)) as { instance: string; sockets: number; resolutions: number }
  const connect = async (user: string, options: { path?: string; origin?: string; on?: Miniflare } = {}) => {
    const response = await (options.on ?? worker).dispatchFetch(`https://api.example.com${options.path ?? "/live"}`, {
      headers: { upgrade: "websocket", origin: options.origin ?? "https://app.example.com", "sec-websocket-protocol": "xonava.live.v1", ...(user ? { cookie: `user=${user}` } : {}) },
    })
    const frames: Record<string, unknown>[] = []
    const result = { status: response.status, protocol: response.headers.get("sec-websocket-protocol"), frames, closed: undefined as number | undefined, send: (frame: unknown) => response.webSocket!.send(typeof frame === "string" ? frame : JSON.stringify(frame)), close: () => response.webSocket!.close(1000) }
    response.webSocket?.addEventListener("message", ({ data }) => { frames.push(JSON.parse(data as string) as Record<string, unknown>) })
    response.webSocket?.addEventListener("close", ({ code }) => { result.closed = code })
    response.webSocket?.accept()
    return result
  }
  const subscribe = async (connection: Awaited<ReturnType<typeof connect>>, id: string, sub = "a") => {
    connection.send({ type: "subscribe", sub, topic: "orders", params: { id } })
    await expect.poll(() => connection.frames.at(-1)).toEqual({ type: "subscribed", sub })
  }

  it("opens, subscribes, signals and answers a ping", async () => {
    const connection = await connect("anna.t1")
    expect(connection).toMatchObject({ status: 101, protocol: "xonava.live.v1" })
    await subscribe(connection, "o1")
    connection.send('{"type":"ping"}')
    await expect.poll(() => connection.frames.at(-1)).toEqual({ type: "pong" })
    await call("/publish?id=o1&tenant=t2"); await call("/publish?id=o2"); await call("/publish?id=o1")
    await expect.poll(() => connection.frames.at(-1)).toEqual({ type: "signal", sub: "a", kind: "changed" })
    expect(connection.frames.map(({ type }) => type)).toEqual(["ready", "subscribed", "pong", "signal"])
    connection.close()
    await expect.poll(async () => (await inspect()).sockets).toBe(0)
  })

  it("refuses at the Worker and again in the object", async () => {
    for (const path of ["/live", "/direct"]) {
      expect((await connect("", { path })).status).toBe(401)
      expect((await connect("anna.t1", { path, origin: "https://evil.example" })).status).toBe(403)
    }
    // A caller of another tenant whose request reached this object.
    expect((await connect("eve.t2", { path: "/direct" })).status).toBe(403)
    expect((await inspect()).sockets).toBe(0)
    expect(await call("/forge")).toMatch(/^refused: .*reserved/)
    expect(await call("/subscribe")).toBe("CONFIGURATION_ERROR")
  })

  it("closes at once on a revocation, and for a message outside the protocol", async () => {
    const [ben, cleo, dora] = [await connect("ben.t1"), await connect("cleo.t1"), await connect("dora.t1")]
    await call("/revoke?user=ben"); expect((await inspect()).sockets).toBe(2)
    await call("/publish?id=o1")
    await expect.poll(() => ben.closed, { timeout: CLOSED_MS }).toBe(4401); expect(ben.frames).toHaveLength(1)
    cleo.send("hello"); await expect.poll(() => cleo.closed).toBe(4400)
    dora.send("x".repeat(513)); await expect.poll(() => dora.closed).toBe(4413)
    await expect.poll(async () => (await inspect()).sockets).toBe(0)
  }, 30_000)

  it("hibernates with its sockets, and checks each again before it sends anything", async () => {
    const [kept, out, lost] = [await connect("fay.t3"), await connect("gus.t3"), await connect("hal.t3")]
    await subscribe(kept, "o1"); await subscribe(out, "o1"); await subscribe(lost, "o9")
    const before = await inspect("?tenant=t3"); expect(before.sockets).toBe(3)
    await new Promise((resolve) => setTimeout(resolve, 14_000))
    await call("/sign-out?user=gus"); await call("/deny?id=o9")
    await call("/publish?id=o1&tenant=t3"); await call("/publish?id=o9&tenant=t3")
    await expect.poll(() => kept.frames.at(-1)).toEqual({ type: "signal", sub: "a", kind: "changed" })
    await expect.poll(() => out.closed).toBe(4401); await expect.poll(() => lost.frames.at(-1)).toEqual({ type: "ended", sub: "a" })
    expect(out.frames.map(({ type }) => type)).toEqual(["ready", "subscribed"]); expect(lost.frames.map(({ type }) => type)).toEqual(["ready", "subscribed", "ended"])
    const after = await inspect("?tenant=t3")
    // Without this the test would prove nothing: the object was really built again.
    expect(after.instance).not.toBe(before.instance); expect(after).toMatchObject({ sockets: 2, resolutions: before.resolutions + 3 })
    await subscribe(kept, "o2", "b")
  }, 60_000)

  it("checks access from its alarm while nothing else happens", async () => {
    const on = start(2_000)
    const connection = await connect("ida.t1", { on })
    await call("/sign-out?user=ida", on)
    await expect.poll(() => connection.closed, { timeout: CLOSED_MS }).toBe(4401)
  }, 30_000)
})
