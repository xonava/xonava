import { once } from "node:events"
import { Agent, createServer, request as httpRequest, type IncomingMessage, type Server } from "node:http"
import express from "express"
import Fastify from "fastify"
import { afterEach, describe, expect, it, vi } from "vitest"
import { z } from "zod"
import { createExpressHandler } from "../../express"
import { fastifyCrudPlugin } from "../../fastify"
import { createFrameworkWriteHandler } from "../createFrameworkWriteHandler"
import type { HttpHandler } from "../frameworkAdapter"
import { createOverloadProtection } from "../overloadProtection"
import { allowAllAbacBundle, allowAllModuleFacts, canonicalRequestNormalization, trustedSession } from "./canonicalRequest"
import { allowUnrestricted } from "./allowUnrestricted"
import { MODULE, testPersistence } from "./writeHandlerHarness"

// The H12 refusals and overload refusals over a real HTTP server: nothing waits for the body, and keep-alive survives it.

const origin = "https://api.example.test"
const cleanup: Array<() => Promise<unknown>> = []
afterEach(async () => { for (const close of cleanup.splice(0)) await close() })

const seen: unknown[] = []
function writeHandler(): HttpHandler {
  const base = canonicalRequestNormalization(trustedSession(), MODULE)
  return createFrameworkWriteHandler({
    adapterDeps: { assertValidCsrf: () => {}, resolveAbacBundle: async ({ moduleKey }) => allowAllAbacBundle(moduleKey), resolveModuleAuthorizationFacts: allowAllModuleFacts },
    requestNormalization: { ...base, resolveTrustedSession: async (args) => args.request.headers.get("x-user") ? base.resolveTrustedSession(args) : undefined },
    scope: { scope: "platform" },
    moduleKey: MODULE,
    action: "create",
    validation: { body: z.object({ value: z.string() }), maxBodyBytes: 2_000_000 },
    skipCapabilityCheck: true,
    createPersistence: () => testPersistence(),
    runtimeCapabilities: { deferredExecution: true, cache: true },
    definition: { key: `${MODULE}.create`, kind: "mutation", idempotency: { mode: "forbidden" }, atomicity: { kind: "standard", mode: "required" }, authorization: allowUnrestricted, execute: async () => ({ ok: true }) } as never,
    resolveInput: async ({ validated }) => { seen.push(validated.validatedBody); return {} },
  })
}

async function listen(kind: string, create: HttpHandler, overload?: ReturnType<typeof createOverloadProtection>): Promise<number> {
  const options = { origin, maxBodyBytes: 2_000_000, ...(overload ? { overload } : {}) }
  let server: Server
  if (kind === "fastify") {
    const app = Fastify()
    const unused = () => new Response()
    await app.register(fastifyCrudPlugin, { ...options, handlers: { list: unused, detail: unused, create, update: unused, delete: unused }, prefix: "/items" })
    await app.listen({ host: "127.0.0.1", port: 0 })
    server = app.server
    cleanup.push(async () => { server.closeAllConnections(); await app.close() })
  } else {
    const app = express()
    app.post("/items", createExpressHandler(create, options))
    server = createServer(app)
    server.listen(0, "127.0.0.1")
    await once(server, "listening")
    cleanup.push(() => new Promise<void>((resolve) => { server.closeAllConnections(); server.close(() => resolve()) }))
  }
  const address = server.address()
  if (!address || typeof address === "string") throw new Error("Missing test server address")
  return address.port
}

const read = async (response: IncomingMessage) => {
  let text = ""
  for await (const chunk of response) text += String(chunk)
  return text
}

/** `body: undefined` with a length sends the headers only, so an answer proves nothing waited for the body. */
function send(port: number, agent: Agent, args: { user?: boolean; body?: string; declare?: number }) {
  return new Promise<{ status: number; connection: string | undefined; port: number; body: string }>((resolve, reject) => {
    const client = httpRequest({ host: "127.0.0.1", port, method: "POST", path: "/items", agent, headers: {
      "content-type": "application/json",
      "content-length": args.declare ?? Buffer.byteLength(args.body ?? ""),
      ...(args.user ? { "x-user": "u-1" } : {}),
    } }, (response) => {
      const localPort = response.socket.localPort!
      void read(response).then((body) => {
        resolve({ status: response.statusCode!, connection: response.headers.connection, port: localPort, body })
        if (args.body === undefined && args.declare !== undefined) client.destroy()
      }, reject)
    })
    client.on("error", reject)
    if (args.body === undefined && args.declare !== undefined) client.flushHeaders()
    else client.end(args.body)
  })
}

describe.each(["express", "fastify"])("%s over a real server", (kind) => {
  const agentFor = () => {
    const agent = new Agent({ keepAlive: true, maxSockets: 1 })
    cleanup.push(async () => agent.destroy())
    return agent
  }
  const valid = JSON.stringify({ value: "ok" })

  it("refuses an unauthenticated caller before any of the body has been sent", async () => {
    const port = await listen(kind, writeHandler())
    expect((await send(port, agentFor(), { declare: 1000 })).status).toBe(401)
  })

  it("reuses the connection after refusing a request whose small body it never read", async () => {
    const port = await listen(kind, writeHandler())
    const agent = agentFor()
    const refused = await send(port, agent, { body: JSON.stringify({ value: "x".repeat(10_000) }) })
    expect(refused.status).toBe(401)
    expect(refused.connection).not.toBe("close")
    seen.length = 0
    const next = await send(port, agent, { user: true, body: valid })
    expect(next.status, next.body).toBe(200)
    expect(next.port).toBe(refused.port)
    expect(seen).toEqual([{ value: "ok" }])
  })

  it("closes the connection rather than drain a large unread body, and serves the next request", async () => {
    const port = await listen(kind, writeHandler())
    const agent = agentFor()
    const refused = await send(port, agent, { declare: 1_000_000 })
    expect(refused).toMatchObject({ status: 401, connection: "close" })
    const next = await send(port, agent, { user: true, body: valid })
    expect(next.status, next.body).toBe(200)
    expect(next.port).not.toBe(refused.port)
  })

  it("delivers the refusal to a client that is still sending a large body", async () => {
    const port = await listen(kind, writeHandler())
    const body = "x".repeat(1_900_000)
    for (let attempt = 0; attempt < 20; attempt++) expect((await send(port, agentFor(), { body })).status).toBe(401)
  })

  it("answers 503 with Retry-After before the body, and frees the slot when a client disconnects", async () => {
    const overload = createOverloadProtection({ maxInFlight: 1, retryAfterSeconds: 7 })
    const entered = Promise.withResolvers<void>()
    const work = vi.fn(async (request: Request) => {
      entered.resolve()
      await new Promise<void>((resolve) => request.signal.addEventListener("abort", () => resolve(), { once: true }))
      return new Response(null, { status: 499 })
    })
    const port = await listen(kind, work, overload)
    const holder = httpRequest({ host: "127.0.0.1", port, method: "POST", path: "/items" })
    holder.on("error", () => undefined)
    holder.end()
    await entered.promise
    const refused = await send(port, agentFor(), { declare: 1000 })
    expect(refused.status).toBe(503)
    expect(work).toHaveBeenCalledOnce()
    holder.destroy()
    await vi.waitFor(() => expect(overload.stats().inFlight).toBe(0))
  })
})
