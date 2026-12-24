import { execFileSync } from "node:child_process"
import { mkdtempSync, readFileSync, rmSync } from "node:fs"
import http, { type IncomingMessage, type ServerResponse } from "node:http"
import https from "node:https"
import type { AddressInfo } from "node:net"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { TLSSocket } from "node:tls"
import { afterEach, describe, expect, it, vi } from "vitest"
import { createNodeWebhookTransport } from "../webhookTransport"

// Loopback stands in for the network: 127.0.0.2 plays the public destination and 127.0.0.1 an internal service.
const servers: http.Server[] = []
afterEach(async () => {
  for (const server of servers.splice(0)) { server.closeAllConnections(); await new Promise((resolve) => server.close(resolve)) }
})

async function listen(host: string, port: number, handler: (request: IncomingMessage, response: ServerResponse) => void, tls?: { key: Buffer; cert: Buffer }) {
  const hits: IncomingMessage[] = []
  const track = (request: IncomingMessage, response: ServerResponse) => { hits.push(request); request.resume(); handler(request, response) }
  const server = tls === undefined ? http.createServer(track) : https.createServer(tls, track)
  servers.push(server as http.Server)
  await new Promise<void>((resolve) => server.listen(port, host, resolve))
  return { hits, port: (server.address() as AddressInfo).port }
}

const ok = (_request: IncomingMessage, response: ServerResponse) => { response.end("fine") }
const request = (url: string, timeoutMs = 2000) => ({ url, headers: { "content-type": "application/json" }, body: "{}", timeoutMs })
const only127002 = (address: string) => address === "127.0.0.2"
const dev = { allowLocalhost: true, isAllowedAddress: only127002 }
const failure = async (promise: Promise<unknown>) => promise.then(() => "sent", (error: { errorClass?: string }) => error.errorClass)

describe("the Node webhook transport", () => {
  it("connects to the address it checked, whatever the name resolves to next (DNS rebinding)", async () => {
    const inside = await listen("127.0.0.1", 0, ok)
    const outside = await listen("127.0.0.2", inside.port, ok)
    const resolve = vi.fn().mockResolvedValueOnce(["127.0.0.2"]).mockResolvedValue(["127.0.0.1"])
    const transport = createNodeWebhookTransport({ allowLocalhost: true, isAllowedAddress: only127002, resolve })
    await expect(transport.send(request(`http://localhost:${inside.port}/hook?a=1`))).resolves.toEqual({ status: 200 })
    expect(resolve).toHaveBeenCalledTimes(1)
    expect(outside.hits.map((hit) => [hit.url, hit.headers.host])).toEqual([["/hook?a=1", `localhost:${inside.port}`]])
    expect(inside.hits).toHaveLength(0)
  })

  it("keeps the host name in Host and SNI and verifies the certificate against it", async () => {
    const directory = mkdtempSync(join(tmpdir(), "wh-tls-"))
    try {
      execFileSync("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "1", "-subj", "/CN=hooks.example.test", "-addext", "subjectAltName=DNS:hooks.example.test", "-keyout", join(directory, "key.pem"), "-out", join(directory, "cert.pem")], { stdio: "ignore" })
      const tls = { key: readFileSync(join(directory, "key.pem")), cert: readFileSync(join(directory, "cert.pem")) }
      const server = await listen("127.0.0.2", 0, ok, tls)
      const options = { ports: [server.port], isAllowedAddress: only127002, resolve: async () => ["127.0.0.2"], ca: tls.cert.toString() }
      await expect(createNodeWebhookTransport(options).send(request(`https://hooks.example.test:${server.port}/h`))).resolves.toEqual({ status: 200 })
      expect(server.hits[0]!.headers.host).toBe(`hooks.example.test:${server.port}`)
      expect((server.hits[0]!.socket as TLSSocket & { servername: string }).servername).toBe("hooks.example.test")
      expect(await failure(createNodeWebhookTransport(options).send(request(`https://other.example.test:${server.port}/h`)))).toBe("tls")
      expect(await failure(createNodeWebhookTransport({ ports: options.ports, isAllowedAddress: only127002, resolve: options.resolve }).send(request(`https://hooks.example.test:${server.port}/h`)))).toBe("tls")
    } finally {
      rmSync(directory, { recursive: true, force: true })
    }
  })

  it("refuses a name when any of its addresses is internal, and internal literals, without connecting", async () => {
    const transport = (addresses: string[]) => createNodeWebhookTransport({ resolve: async () => addresses })
    for (const addresses of [["127.0.0.1"], ["8.8.8.8", "10.0.0.1"], ["::ffff:127.0.0.1"], ["169.254.169.254"], ["not-an-address"]]) {
      expect(await failure(transport(addresses).send(request("https://example.test/"))), String(addresses)).toBe("blocked_address")
    }
    expect(await failure(transport([]).send(request("https://example.test/")))).toBe("dns")
    expect(await failure(transport(["8.8.8.8"]).send(request("https://2130706433/")))).toBe("invalid_url")
    expect(await failure(createNodeWebhookTransport({ resolve: async () => { throw new Error("no") } }).send(request("https://example.test/")))).toBe("dns")
  })

  it("refuses a redirect to an internal address without following it", async () => {
    const inside = await listen("127.0.0.1", 0, ok)
    const outside = await listen("127.0.0.2", 0, (_request, response) => { response.writeHead(302, { location: `http://127.0.0.1:${inside.port}/metadata` }); response.end() })
    const transport = createNodeWebhookTransport({ ...dev, resolve: async () => ["127.0.0.2"] })
    expect(await failure(transport.send(request(`http://localhost:${outside.port}/`)))).toBe("redirect")
    expect(inside.hits).toHaveLength(0)
  })

  it("returns the status and Retry-After without waiting for the body", async () => {
    const server = await listen("127.0.0.2", 0, (_request, response) => { response.writeHead(429, { "retry-after": "7" }); response.write("x".repeat(1024)) })
    const transport = createNodeWebhookTransport({ ...dev, resolve: async () => ["127.0.0.2"] })
    await expect(transport.send(request(`http://localhost:${server.port}/`))).resolves.toEqual({ status: 429, retryAfter: "7" })
  })

  it("bounds the whole attempt in time, resolution included", async () => {
    const server = await listen("127.0.0.2", 0, () => {})
    const transport = createNodeWebhookTransport({ ...dev, resolve: async () => ["127.0.0.2"] })
    expect(await failure(transport.send(request(`http://localhost:${server.port}/`, 100)))).toBe("timeout")
    const stuck = createNodeWebhookTransport({ resolve: () => new Promise(() => {}) })
    expect(await failure(stuck.send(request("https://example.test/", 50)))).toBe("timeout")
  })

  it("reports a refused connection", async () => {
    const transport = createNodeWebhookTransport({ ...dev, resolve: async () => ["127.0.0.2"] })
    expect(await failure(transport.send(request("http://localhost:1/")))).toBe("connect")
  })
})
