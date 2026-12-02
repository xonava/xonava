import { describe, expect, it, vi } from "vitest"
import { z } from "zod"
import * as v from "valibot"
import { type } from "arktype"
import type { EntityValidationSchemaInputs } from "@xonava/core/entity"
import type { ValidationSchemaInput } from "@xonava/core/kernel"
import { createFetchCrudRouter } from "../../fetch"
import { createFrameworkWriteHandler } from "../createFrameworkWriteHandler"
import { parseJsonBodySafely } from "../requestBody"
import { createFrameworkErrorHandler } from "../handleFrameworkCoreError"
import { ConflictError } from "@xonava/core/domain"
import { httpCrudFixture } from "./httpCrudFixture"
import { allowAllAbacBundle, allowAllModuleFacts, canonicalRequestNormalization } from "./canonicalRequest"
import { KEY_HEADER, grantingIdempotencyPort } from "./testIdempotency"

const ORIGIN = "https://api.example.test"
type Body = { name: string }
type Schemas = EntityValidationSchemaInputs<unknown, Body, Body>

const validators: Record<string, () => Schemas> = {
  zod: () => ({ createBody: z.object({ name: z.string().min(1) }), updateBody: z.object({ name: z.string().min(1) }), idParams: z.object({ id: z.string().min(2) }) }),
  valibot: () => ({ createBody: v.object({ name: v.pipe(v.string(), v.minLength(1)) }), updateBody: v.object({ name: v.pipe(v.string(), v.minLength(1)) }), idParams: v.object({ id: v.pipe(v.string(), v.minLength(2)) }) }),
  arktype: () => ({ createBody: type({ name: "string > 0" }), updateBody: type({ name: "string > 0" }), idParams: type({ id: "string >= 2" }) }),
}

const json = { "content-type": "application/json" }

async function call(route: (request: Request) => Promise<Response>, method: string, path: string, body?: string, headers: Record<string, string> = {}) {
  const response = await route(new Request(ORIGIN + path, { method, headers: { ...json, ...(method === "GET" ? {} : KEY_HEADER), ...headers }, ...(body !== undefined ? { body } : {}) }))
  const text = await response.text()
  return { status: response.status, body: text ? (JSON.parse(text) as Record<string, unknown>) : undefined }
}

function issuePaths(body: Record<string, unknown> | undefined): string[] {
  return ((body?.details ?? []) as Array<{ path: string }>).map(issue => issue.path).sort()
}

describe.each(Object.keys(validators))("CRUD routes validated with %s", name => {
  function setup() {
    const fixture = httpCrudFixture({ validation: validators[name]!() })
    return { ...fixture, route: createFetchCrudRouter({ "/people": fixture.handlers }) }
  }

  it("creates, reads and updates a row with valid input", async () => {
    const { route, rows } = setup()
    const created = await call(route, "POST", "/people", '{"name":"Ada"}')
    expect(created.status).toBe(201)
    const id = created.body!.id as string
    expect(rows.get(id)).toMatchObject({ name: "Ada", tenantId: "tenant-1", version: 1 })
    expect((await call(route, "GET", `/people/${id}`)).body).toMatchObject({ id, name: "Ada" })
    const updated = await call(route, "PATCH", `/people/${id}`, '{"name":"Grace"}', { "if-match": "1" })
    expect(updated.status).toBe(200)
    expect(rows.get(id)).toMatchObject({ name: "Grace", version: 2 })
  })

  it.each([
    ["a missing field", "{}"],
    ["a wrong type", '{"name":7}'],
    ["an empty string", '{"name":""}'],
    ["a non-object body", "[]"],
  ])("refuses %s with 400 VALIDATION_ERROR naming the field, and writes nothing", async (_case, body) => {
    const { route, repository } = setup()
    const response = await call(route, "POST", "/people", body)
    expect(response.status).toBe(400)
    expect(response.body).toMatchObject({ error: "Validation failed", code: "VALIDATION_ERROR" })
    expect((response.body!.details as unknown[]).length).toBeGreaterThan(0)
    if (body !== "[]") expect(issuePaths(response.body)).toEqual(["name"])
    expect(repository.insert).not.toHaveBeenCalled()
  })

  it("refuses an invalid update body before reading the row", async () => {
    const { route, rows, repository } = setup()
    rows.set("p1", { id: "p1", tenantId: "tenant-1", name: "Ada", version: 1 })
    const response = await call(route, "PATCH", "/people/p1", '{"name":5}', { "if-match": "1" })
    expect(response.status).toBe(400)
    expect(issuePaths(response.body)).toEqual(["name"])
    expect(rows.get("p1")).toMatchObject({ name: "Ada", version: 1 })
    expect(repository.updateOneWhereReturning).not.toHaveBeenCalled()
  })

  it("validates path parameters with the idParams schema", async () => {
    const { route, rows } = setup()
    rows.set("p1", { id: "p1", tenantId: "tenant-1", name: "Ada", version: 1 })
    expect((await call(route, "GET", "/people/p1")).status).toBe(200)
    const short = await call(route, "GET", "/people/x")
    expect(short.status).toBe(400)
    expect(issuePaths(short.body)).toEqual(["id"])
  })
})

describe("validators agree", () => {
  it("answers the same status, code and issue paths for the same requests", async () => {
    const requests: Array<[string, string, string | undefined]> = [
      ["POST", "/people", '{"name":"Ada"}'],
      ["POST", "/people", "{}"],
      ["POST", "/people", '{"name":null}'],
      ["POST", "/people", '{"name":""}'],
      ["POST", "/people", '"text"'],
      ["GET", "/people/x", undefined],
      ["GET", "/people/missing", undefined],
    ]
    const outcomes: Record<string, unknown[]> = {}
    for (const name of Object.keys(validators)) {
      const route = createFetchCrudRouter({ "/people": httpCrudFixture({ validation: validators[name]!() }).handlers })
      outcomes[name] = []
      for (const [method, path, body] of requests) {
        const response = await call(route, method, path, body)
        outcomes[name].push([method, path, response.status, response.body?.code, response.status === 400 && body !== '"text"' ? issuePaths(response.body) : null])
      }
    }
    expect(outcomes.valibot).toEqual(outcomes.zod)
    expect(outcomes.arktype).toEqual(outcomes.zod)
  })
})

/**
 * A custom write handler whose resolveInput records what validation produced and then stops the request with a
 * conflict, so the test observes validation without a persistence stack: 409 means validation passed.
 */
function writeHandler(validation: { params?: ValidationSchemaInput; query?: ValidationSchemaInput; body?: ValidationSchemaInput }) {
  const seen: unknown[] = []
  const handler = createFrameworkWriteHandler({
    adapterDeps: { assertValidCsrf: () => undefined, createIdempotencyPort: grantingIdempotencyPort, resolveModuleAuthorizationFacts: allowAllModuleFacts, resolveAbacBundle: async ({ moduleKey }) => allowAllAbacBundle(moduleKey) },
    requestNormalization: canonicalRequestNormalization(undefined, "http.custom"),
    moduleKey: "http.custom", action: "create", skipCapabilityCheck: true,
    scope: { scope: "platform" },
    createPersistence: vi.fn(),
    runtimeCapabilities: { deferredExecution: false, cache: false },
    definition: { key: "http.custom.create", kind: "mutation", idempotency: { mode: "required" }, atomicity: { kind: "standard", mode: "required" }, authorization: { authorize: async () => ({ allowed: true }) }, execute: vi.fn() },
    resolveResourceIdentity: () => ({ entity: "custom", id: "1" }),
    recoverCommittedResponse: async () => null,
    resolveInput: async ({ validated }) => { seen.push(validated); throw new ConflictError("stop after validation") },
    validation,
  })
  const route = (request: Request) => Promise.resolve(handler(request, { params: Promise.resolve({ id: "p1" }) }))
  return { route, seen }
}

describe("createFrameworkWriteHandler with Standard Schema", () => {
  it("validates params, query and body with Valibot, including an asynchronous body check", async () => {
    const { route, seen } = writeHandler({
      params: v.object({ id: v.string() }),
      query: v.object({ mode: v.picklist(["fast", "safe"]) }),
      body: v.objectAsync({ name: v.pipeAsync(v.string(), v.checkAsync(async value => value !== "taken", "name is taken")) }),
    })
    expect((await call(route, "POST", "/x?mode=fast", '{"name":"Ada","extra":1}')).status).toBe(409)
    expect(seen).toEqual([{ validatedParams: { id: "p1" }, validatedQuery: { mode: "fast" }, validatedBody: { name: "Ada" } }])
    const taken = await call(route, "POST", "/x?mode=fast", '{"name":"taken"}')
    expect(taken.status).toBe(400)
    expect(taken.body).toEqual({ error: "Validation failed", code: "VALIDATION_ERROR", details: [{ code: "invalid", path: "name", message: "name is taken" }] })
    const badQuery = await call(route, "POST", "/x?mode=slow", '{"name":"Ada"}')
    expect(badQuery.status).toBe(400)
    expect(issuePaths(badQuery.body)).toEqual(["mode"])
    expect(seen).toHaveLength(1)
  })

  it("validates with ArkType", async () => {
    const { route, seen } = writeHandler({ params: type({ id: "string" }), body: type({ name: "string" }) })
    expect((await call(route, "POST", "/x", '{"name":"Ada"}')).status).toBe(409)
    expect(seen).toEqual([{ validatedParams: { id: "p1" }, validatedQuery: undefined, validatedBody: { name: "Ada" } }])
    const bad = await call(route, "POST", "/x", '{"name":1}')
    expect(bad.status).toBe(400)
    expect(issuePaths(bad.body)).toEqual(["name"])
    expect(seen).toHaveLength(1)
  })

  it("refuses an asynchronous params schema as a configuration error, not a client error", async () => {
    const { route, seen } = writeHandler({ params: v.objectAsync({ id: v.pipeAsync(v.string(), v.checkAsync(async () => true, "never")) }) })
    const response = await route(new Request(`${ORIGIN}/x`, { method: "POST", headers: KEY_HEADER }))
    expect(response.status).toBe(500)
    expect(await response.json()).toEqual({ error: "Internal Server Error", code: "INTERNAL_SERVER_ERROR" })
    expect(seen).toEqual([])
  })
})

describe("parseJsonBodySafely with Standard Schema", () => {
  it("returns the schema output and maps failures like Zod", async () => {
    const schema = v.object({ n: v.number() })
    const ok = await parseJsonBodySafely(new Request(ORIGIN, { method: "POST", headers: json, body: '{"n":1,"x":2}' }), schema)
    expect(ok).toEqual({ n: 1 })
    const error = await parseJsonBodySafely(new Request(ORIGIN, { method: "POST", headers: json, body: '{"n":"1"}' }), schema).catch((e: unknown) => e)
    const response = createFrameworkErrorHandler()(error)
    expect(response.status).toBe(400)
    expect(issuePaths(await response.json() as Record<string, unknown>)).toEqual(["n"])
  })
})
