import { beforeEach, describe, expect, it, vi } from "vitest"
import { ConfigurationError, NotFoundError, ValidationError } from "@xonava/core/domain"
import { MAX_IDEMPOTENCY_KEY_LENGTH } from "../idempotency"
import { bodyOf, idempotentConfig, makeWrite, passthroughSchema, scriptedPort } from "./writeHandlerHarness"

const spy = vi.hoisted(() => ({ errors: [] as unknown[] }))
vi.mock("../handleFrameworkCoreError", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../handleFrameworkCoreError")>()
  return {
    ...actual,
    createFrameworkErrorHandler: (options?: Parameters<typeof actual.createFrameworkErrorHandler>[0]) => {
      const inner = actual.createFrameworkErrorHandler(options)
      return (error: unknown, metadata?: Parameters<typeof inner>[1]) => { spy.errors.push(error); return inner(error, metadata) }
    },
  }
})
beforeEach(() => { spy.errors.length = 0 })

type Snapshot = { scope: string; key: string; fingerprint: string }
const derivedFromBody = { mode: "derived", key: (input: { order: string }) => `order:${input.order}` }
const inputConfig = (extra: Record<string, unknown> = {}) => idempotentConfig({
  validation: { body: passthroughSchema },
  resolveInput: async ({ validated }: { validated: { validatedBody?: unknown } }) => validated.validatedBody,
  ...extra,
})
const body = (value: unknown) => JSON.stringify(value)
const post = { body: body({ order: "o-1", note: "a" }), headers: { "content-type": "application/json" } }

/** An in-memory store keyed by scope and key, answering replay for the same fingerprint and conflict for another. */
function storingPort() {
  const port = scriptedPort()
  const stored = new Map<string, { fingerprint: string; result?: unknown }>()
  port.acquire.mockImplementation(async (request: Snapshot & { leaseDurationMs: number }) => {
    port.snapshots.push({ ...request })
    const id = `${request.scope}|${request.key}`
    const found = stored.get(id)
    if (!found) { stored.set(id, { fingerprint: request.fingerprint }); return { outcome: "acquired" as const, token: "t" } }
    if (found.fingerprint !== request.fingerprint) return { outcome: "conflict" as const }
    return found.result ? { outcome: "replay" as const, result: found.result as never } : { outcome: "in-progress" as const }
  })
  port.complete.mockImplementation((async (completion: Snapshot & { result: unknown }) => { stored.get(`${completion.scope}|${completion.key}`)!.result = completion.result }) as never)
  return port
}

describe("idempotency policy: required", () => {
  it("refuses a write without an Idempotency-Key with the missing-header error", async () => {
    const { send, execute, port } = makeWrite(inputConfig(), { definition: { idempotency: { mode: "required" } } })
    const response = await send({ ...post, key: null })
    expect(response.status).toBe(400)
    expect(await bodyOf(response)).toEqual({ error: "A required request header is missing", code: "REQUIRED_HEADER_MISSING", details: { header: "Idempotency-Key" } })
    expect(execute).not.toHaveBeenCalled()
    expect(port.acquire).not.toHaveBeenCalled()
  })
  it("acquires a receipt under the client key", async () => {
    const { send, port } = makeWrite(inputConfig(), { definition: { idempotency: { mode: "required" } } })
    expect((await send({ ...post, key: "client-key" })).status).toBe(200)
    expect(port.snapshots.map(entry => entry.key)).toEqual(["client-key"])
  })
})

describe("idempotency policy: derived", () => {
  const options = { definition: { idempotency: derivedFromBody } }

  it("refuses a client-supplied Idempotency-Key with 400 IDEMPOTENCY_KEY_NOT_ALLOWED before any I/O", async () => {
    const { send, execute, port, resolveInput, deps } = makeWrite(inputConfig(), options)
    const createIdempotencyPort = vi.spyOn(deps, "createIdempotencyPort" as never)
    const response = await send({ ...post, key: "client-key" })
    expect(response.status).toBe(400)
    expect(await bodyOf(response)).toEqual({ error: "An Idempotency-Key is not accepted for this operation", code: "IDEMPOTENCY_KEY_NOT_ALLOWED", details: { header: "Idempotency-Key" } })
    expect(port.acquire).not.toHaveBeenCalled()
    expect(createIdempotencyPort).not.toHaveBeenCalled()
    expect(resolveInput).not.toHaveBeenCalled()
    expect(execute).not.toHaveBeenCalled()
  })
  it("ignores a whitespace-only header, which is no header", async () => {
    const { send, port } = makeWrite(inputConfig(), options)
    expect((await send({ ...post, key: "   " })).status).toBe(200)
    expect(port.snapshots.map(entry => entry.key)).toEqual(["order:o-1"])
  })
  it("acquires under the derived key and replays the stored response for the same input", async () => {
    const port = storingPort()
    const resolveInput = vi.fn(async ({ validated }: { validated: { validatedBody?: unknown } }) => validated.validatedBody)
    const { send, execute } = makeWrite(inputConfig({ resolveInput }), { ...options, port })
    const first = await send(post)
    expect(first.status).toBe(200)
    expect(await bodyOf(first)).toEqual({ id: "created" })
    const second = await send(post)
    expect(second.status).toBe(200)
    expect(await bodyOf(second)).toEqual({ id: "created" })
    expect(execute).toHaveBeenCalledOnce()
    expect(resolveInput).toHaveBeenCalledTimes(2)
    expect(port.snapshots.map(entry => entry.key)).toEqual(["order:o-1", "order:o-1"])
    expect(port.snapshots[0]!.fingerprint).toBe(port.snapshots[1]!.fingerprint)
  })
  it("answers a fingerprint conflict when different input derives the same key", async () => {
    const port = storingPort()
    const { send, execute } = makeWrite(inputConfig(), { ...options, port })
    expect((await send(post)).status).toBe(200)
    const other = await send({ ...post, body: body({ order: "o-1", note: "different" }) })
    expect(other.status).toBe(409)
    expect(port.snapshots[0]!.key).toBe(port.snapshots[1]!.key)
    expect(port.snapshots[0]!.fingerprint).not.toBe(port.snapshots[1]!.fingerprint)
    expect(execute).toHaveBeenCalledOnce()
  })
  it("replays a committed derived delete instead of failing when the row is gone", async () => {
    const rows = new Set(["o-1"])
    const port = storingPort()
    const execute = async () => { if (!rows.delete("o-1")) throw new NotFoundError("gone"); return { message: "Deleted" } }
    const { send } = makeWrite(inputConfig(), { ...options, port, execute })
    const first = await send(post)
    expect(first.status).toBe(200)
    expect(rows.has("o-1")).toBe(false)
    const retry = await send(post)
    expect(retry.status).toBe(200)
    expect(await bodyOf(retry)).toEqual({ message: "Deleted" })
  })
  it("refuses derived with resolveExistingRecord at build time, suggesting required", () => {
    expect(() => makeWrite(inputConfig({ resolveExistingRecord: async () => ({}) }), options)).toThrow(ConfigurationError)
    expect(() => makeWrite(inputConfig({ resolveExistingRecord: async () => ({}) }), options)).toThrow(/declare idempotency mode "required"/)
    expect(() => makeWrite(inputConfig({ resolveExistingRecord: async () => ({}) }), { definition: { idempotency: { mode: "required" } } })).not.toThrow()
  })
  it("abandons nothing and runs nothing when resolving the input fails before the key exists", async () => {
    const { send, execute, port } = makeWrite(inputConfig({ resolveInput: async () => { throw new Error("boom") } }), options)
    expect((await send(post)).status).toBe(500)
    expect(port.acquire).not.toHaveBeenCalled()
    expect(port.abandon).not.toHaveBeenCalled()
    expect(execute).not.toHaveBeenCalled()
  })
  it.each([
    ["an empty string", ""],
    ["a whitespace-only string", "   "],
    ["a key with surrounding whitespace", " k"],
    ["a key with trailing whitespace", "k "],
    ["a non-string", 5],
    ["undefined", undefined],
    ["null", null],
    ["a key over the length limit", "k".repeat(MAX_IDEMPOTENCY_KEY_LENGTH + 1)],
  ])("refuses %s as the derived key with a ValidationError before any I/O", async (label, derived) => {
    const { send, execute, port } = makeWrite(inputConfig(), { definition: { idempotency: { mode: "derived", key: () => derived } } })
    const response = await send(post)
    expect(response.status).toBe(400)
    expect((await bodyOf(response) as { code: string }).code).toBe("VALIDATION_ERROR")
    expect(spy.errors).toEqual([new ValidationError(label === "a key over the length limit" ? "Derived idempotency key is too long" : "Derived idempotency key must be a non-empty string without surrounding whitespace")])
    expect(port.acquire).not.toHaveBeenCalled()
    expect(execute).not.toHaveBeenCalled()
  })
  it("accepts a key of exactly the length limit", async () => {
    const { send, port } = makeWrite(inputConfig(), { definition: { idempotency: { mode: "derived", key: () => "k".repeat(MAX_IDEMPOTENCY_KEY_LENGTH) } } })
    expect((await send(post)).status).toBe(200)
    expect(port.snapshots[0]!.key).toHaveLength(MAX_IDEMPOTENCY_KEY_LENGTH)
  })
  it("passes the resolved operation input to the key function", async () => {
    const key = vi.fn((input: unknown) => `k:${JSON.stringify(input)}`)
    const { send, port } = makeWrite(inputConfig(), { definition: { idempotency: { mode: "derived", key } } })
    await send(post)
    expect(key).toHaveBeenCalledWith({ order: "o-1", note: "a" })
    expect(port.snapshots[0]!.key).toBe(`k:${JSON.stringify({ order: "o-1", note: "a" })}`)
  })
  it("stores the same scope and fingerprint as a required operation with the equal client key", async () => {
    const derived = makeWrite(inputConfig(), options)
    const required = makeWrite(inputConfig(), { definition: { idempotency: { mode: "required" } } })
    await derived.send(post)
    await required.send({ ...post, key: "order:o-1" })
    expect(derived.port.snapshots).toHaveLength(1)
    expect(derived.port.snapshots[0]).toEqual(required.port.snapshots[0])
  })
})

describe("idempotency policy: required and forbidden resolve the input once, after the reservation", () => {
  it("resolves the input once per request for each mode", async () => {
    for (const idempotency of [{ mode: "required" }, { mode: "forbidden" }, derivedFromBody]) {
      const resolveInput = vi.fn(async ({ validated }: { validated: { validatedBody?: unknown } }) => validated.validatedBody)
      const { send } = makeWrite(inputConfig({ resolveInput }), { definition: { idempotency } })
      expect((await send({ ...post, ...(idempotency.mode === "required" ? { key: "k" } : { key: null }) })).status).toBe(200)
      expect(resolveInput).toHaveBeenCalledOnce()
    }
  })
})

describe("idempotency policy: forbidden", () => {
  const options = { definition: { idempotency: { mode: "forbidden" } } }

  it("refuses a supplied Idempotency-Key with 400 IDEMPOTENCY_KEY_NOT_ALLOWED", async () => {
    const { send, execute, port } = makeWrite({}, options)
    const response = await send({ key: "client-key" })
    expect(response.status).toBe(400)
    expect(await bodyOf(response)).toEqual({ error: "An Idempotency-Key is not accepted for this operation", code: "IDEMPOTENCY_KEY_NOT_ALLOWED", details: { header: "Idempotency-Key" } })
    expect(port.acquire).not.toHaveBeenCalled()
    expect(execute).not.toHaveBeenCalled()
  })
  it("refuses a handler built over a read definition", () => {
    const read = { key: "r", kind: "read", exposure: "public", execute: vi.fn() }
    expect(() => makeWrite({ definition: read })).toThrow(new ConfigurationError('Write handler for "test.module" requires a mutation operation definition'))
  })
  it("runs without a key and never touches the idempotency port", async () => {
    const { send, execute, port, deps } = makeWrite({}, options)
    const createIdempotencyPort = vi.spyOn(deps, "createIdempotencyPort" as never)
    const response = await send({ key: null })
    expect(response.status).toBe(200)
    expect(execute).toHaveBeenCalledOnce()
    expect(createIdempotencyPort).not.toHaveBeenCalled()
    for (const method of [port.acquire, port.renew, port.complete, port.abandon, port.markCommittedInTransaction]) expect(method).not.toHaveBeenCalled()
  })
})
