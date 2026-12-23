import { describe, expect, it, vi } from "vitest"
import { createFetchWebhookTransport } from "../transport"

const send = (url = "https://example.com/h", extra: { signal?: AbortSignal; timeoutMs?: number } = {}) => ({ url, headers: { "webhook-id": "a" }, body: "{}", timeoutMs: 1000, ...extra })
const failure = (promise: Promise<unknown>) => promise.then(() => "sent", (error: { errorClass?: string; message: string }) => `${error.errorClass}: ${error.message}`)

describe("the fetch webhook transport", () => {
  it("posts without following redirects and returns status and Retry-After, never the body", async () => {
    const cancel = vi.fn()
    const fetch = vi.fn(async (_url: unknown, _init?: RequestInit) => new Response(new ReadableStream({ cancel }), { status: 429, headers: { "retry-after": "9" } }))
    await expect(createFetchWebhookTransport({ fetch }).send(send())).resolves.toEqual({ status: 429, retryAfter: "9" })
    expect(fetch.mock.calls[0]![0]).toBe("https://example.com/h")
    expect(fetch.mock.calls[0]![1]).toMatchObject({ method: "POST", redirect: "manual", body: "{}", headers: { "webhook-id": "a" } })
    expect(cancel).toHaveBeenCalled()
    await expect(createFetchWebhookTransport({ fetch: async () => new Response(null, { status: 204 }) }).send(send())).resolves.toEqual({ status: 204 })
  })

  it("refuses redirects, IP literals and local names", async () => {
    const fetch = vi.fn(async () => new Response(null, { status: 302, headers: { location: "http://127.0.0.1/" } }))
    const transport = createFetchWebhookTransport({ fetch })
    expect(await failure(transport.send(send()))).toContain("redirect:")
    fetch.mockClear()
    for (const url of ["https://8.8.8.8/", "https://[::1]/", "https://2130706433/"]) expect(await failure(transport.send(send(url)))).toMatch(/blocked_address|invalid_url/)
    for (const url of ["https://localhost/", "https://a.internal/", "http://example.com/"]) expect(await failure(transport.send(send(url)))).toContain("invalid_url:")
    expect(fetch).not.toHaveBeenCalled()
  })

  it("allows localhost only when asked", async () => {
    const transport = createFetchWebhookTransport({ allowLocalhost: true, ports: [8787], fetch: async () => new Response(null) })
    await expect(transport.send(send("http://localhost:8787/h"))).resolves.toEqual({ status: 200 })
  })

  it("reports failures and timeouts without the platform's message", async () => {
    const broken = createFetchWebhookTransport({ fetch: async () => { throw new Error("connect to 10.0.0.1 failed") } })
    expect(await failure(broken.send(send()))).toBe("network: the request failed")
    const hanging = createFetchWebhookTransport({ fetch: (_url, init) => new Promise((_, reject) => init!.signal!.addEventListener("abort", () => reject(new Error("aborted")))) })
    expect(await failure(hanging.send(send(undefined, { timeoutMs: 20 })))).toContain("timeout:")
    const controller = new AbortController()
    const cancelled = failure(hanging.send(send(undefined, { signal: controller.signal })))
    controller.abort()
    expect(await cancelled).toContain("network:")
  })
})
