import { unrelatedKeySession } from "./restrictedKey"
import { createOperationClient } from "../../client/createOperationClient"
import { describe, expect, expectTypeOf, it } from "vitest"
import { encodeExecutionScopeId, freezeRequestContext } from "@xonava/core/domain"
import { createFieldEncryption } from "@xonava/core/encryption"
import { createOperationContext } from "@xonava/core/operation"
import { createUnrestrictedMutationPlan } from "@xonava/core/security"
import { createInMemoryWebhookStore, createWebhooks, webhookOperationKey, WEBHOOK_ACTIONS, type WebhookAction } from "@xonava/core/webhooks"
import { validateJsonSchema } from "@xonava/core/serialization"
import { compileContractSchema, generateOpenApiDocument } from "../../openapi"
import { createWebhookHttpHandlers, webhookRouteBindings, webhookRouteContracts } from "../webhooks"
import { canonicalRequestNormalization, trustedSession } from "./canonicalRequest"

function setup(options: { allow?: boolean; csrf?: () => void; session?: ReturnType<typeof trustedSession> } = {}) {
  const jobs: Array<{ job: { payload: unknown; executionScope: unknown; idempotencyKey: string } }> = []
  const answers: number[] = []
  const scope = { kind: "tenant", tenantId: "t1" } as const
  const key = crypto.getRandomValues(new Uint8Array(32))
  const persistence = {
    dialect: "test", capabilities: { interactiveTransactions: true }, repository: () => { throw new Error("unused") },
    runInTransaction: async (work: (scoped: unknown) => unknown) => work(persistence),
  } as never as import("@xonava/core/persistence").PersistenceProvider
  const webhooks = createWebhooks({
    store: createInMemoryWebhookStore(),
    jobs: { enqueue: async (args: (typeof jobs)[number]) => { if (!jobs.some((job) => job.job.idempotencyKey === args.job.idempotencyKey)) jobs.push(args) } } as never,
    encryption: createFieldEncryption({ keys: { currentKey: async () => ({ id: "k1", material: key }), keyById: async () => ({ id: "k1", material: key }) } as never }),
    transport: {
      async send() {
        const status = answers.shift() ?? 200
        if (status === 0) throw new Error("unreachable")
        return { status }
      },
    },
    events: [{ type: "order.created", project: () => ({}) }],
    environment: createOperationContext({ auditSinkFactory: { create: () => ({ write: async () => {} }) }, persistence, runtimeCapabilities: { deferredExecution: false, cache: false } }),
    system: ({ operationKey }) => {
      const actor = { id: "system", kind: "human", authentication: { kind: "authenticated", method: "s", authenticatedAt: "2026-01-01T00:00:00.000Z" } } as const
      const identity = { actor, subject: actor }
      const scopeId = encodeExecutionScopeId(scope)
      return freezeRequestContext({ requestId: "r", correlationId: "c", identity, scope, scopeId, authority: { identity, correlationId: "c", grant: { grantId: "g", source: { kind: "route", routeKey: "r" }, target: { scope, scopeId }, purpose: "p", reason: "t", issuedAt: "2026-01-01T00:00:00.000Z", policy: { policyKey: "p", policyVersion: 1, policyDigest: "d", evaluatedAt: "2026-01-01T00:00:00.000Z", authorizationModel: "snapshot" }, delegationChain: [], impersonation: { kind: "none" } } }, route: { routeKey: "r", operationKey, definitionVersion: 1 }, signal: new AbortController().signal })
    },
    authorize: ({ action, operation }) => {
      if (options.allow === false) return { allowed: false }
      if (/\.(get|list)$/.test(action)) return { allowed: true }
      const request = operation.request!
      return { allowed: true, plan: createUnrestrictedMutationPlan({ identity: request.identity, scope: request.scope, writableFields: new Set<string>() }) }
    },
  })
  const base = canonicalRequestNormalization(options.session ?? trustedSession(scope))
  const handlers = createWebhookHttpHandlers({
    webhooks,
    normalization: { ...base, routeBindings: { ...base.routeBindings, ...webhookRouteBindings({ scopeResolution: { kind: "fixed", scope } }) } },
    adapterDeps: { assertValidCsrf: options.csrf ?? (() => undefined) },
  })
  const request = (method: string, path: string, body?: unknown) => new Request(`https://app.example/webhooks${path}`, { method, ...(body === undefined ? {} : { headers: { "content-type": "application/json" }, body: typeof body === "string" ? body : JSON.stringify(body) }) })
  const run = async () => {
    for (const { job } of jobs.splice(0)) await webhooks.jobDefinition.execute({ payload: webhooks.jobDefinition.decodePayload(job.payload), executionScope: job.executionScope } as never)
  }
  return { handlers, request, run, answers }
}

const create = { url: "https://example.com/hook", eventTypes: ["order.created"] }

describe("webhook HTTP routes", () => {
  it("creates, reads, lists and deletes, returning the secret only on creation", async () => {
    const { handlers, request } = setup()
    const created = await handlers["endpoints.create"](request("POST", "/endpoints", create))
    expect(created.status).toBe(201)
    const { endpoint, secret } = (await created.json()) as { endpoint: { id: string }; secret: string }
    expect(secret).toMatch(/^whsec_/)
    for (const response of [
      await handlers["endpoints.get"](request("GET", `/endpoints/${endpoint.id}`), { id: endpoint.id }),
      await handlers["endpoints.list"](request("GET", "/endpoints?limit=10")),
      await handlers["endpoints.update"](request("PATCH", `/endpoints/${endpoint.id}`, { description: "d" }), { id: endpoint.id }),
      await handlers["endpoints.pause"](request("POST", `/endpoints/${endpoint.id}/pause`), { id: endpoint.id }),
    ]) {
      expect(response.status).toBe(200)
      expect(await response.text()).not.toContain(secret.slice(6))
    }
    expect((await handlers["endpoints.delete"](request("DELETE", `/endpoints/${endpoint.id}`), { id: endpoint.id })).status).toBe(200)
    expect((await handlers["endpoints.get"](request("GET", `/endpoints/${endpoint.id}`), { id: endpoint.id })).status).toBe(404)
  })

  it("refuses bad input, an id in the body, a denied caller and a failed CSRF check", async () => {
    const { handlers, request } = setup()
    expect((await handlers["endpoints.create"](request("POST", "/endpoints", { ...create, url: "https://127.0.0.1/x" }))).status).toBe(400)
    expect((await handlers["endpoints.create"](request("POST", "/endpoints", "[]"))).status).toBe(400)
    expect((await handlers["endpoints.create"](request("POST", "/endpoints", "{"))).status).toBe(400)
    expect((await handlers["endpoints.update"](request("PATCH", "/endpoints/a", { id: "other" }), { id: "a" })).status).toBe(400)
    expect((await handlers["endpoints.get"](request("GET", "/endpoints/"), {})).status).toBe(400)
    const denied = setup({ allow: false })
    expect((await denied.handlers["endpoints.create"](denied.request("POST", "/endpoints", create))).status).toBe(403)
    const forged = setup({ csrf: () => { throw new Error("csrf") } })
    expect((await forged.handlers["endpoints.create"](forged.request("POST", "/endpoints", create))).status).not.toBe(201)
  })

  it("answers every route with exactly what its contract declares", async () => {
    const { handlers, request, run, answers } = setup()
    const contracts = Object.values(webhookRouteContracts())
    const seen = new Set<string>()
    const declared = new Set<string>()
    // Objects are strict on their own; this also records which declared properties some real response carried. A shape
    // is named by its properties, so the one shared by several routes is judged over all of them.
    const walk = (schema: any, value: unknown): void => {
      if (schema?.items !== undefined) for (const item of (value as unknown[] | undefined) ?? []) walk(schema.items, item)
      if (schema?.properties === undefined) return
      const shape = Object.keys(schema.properties).join()
      for (const [name, child] of Object.entries(schema.properties)) {
        declared.add(`${shape}:${name}`)
        if (value === undefined || !Object.hasOwn(value as object, name)) continue
        seen.add(`${shape}:${name}`)
        walk(child, (value as Record<string, unknown>)[name])
      }
    }
    const call = async (action: WebhookAction, method: string, path: string, body?: unknown, id?: string) => {
      const response = await handlers[action](request(method, path, body), id === undefined ? {} : { id })
      const json = (await response.json()) as any
      expect(response.status, `${action}: ${JSON.stringify(json)}`).toBeLessThan(300)
      const schema = compileContractSchema(contracts.find((contract) => contract.routeKey === webhookOperationKey(action))!.output, action) as any
      expect(validateJsonSchema(schema, json, { resolve: () => undefined }), `${action}: ${JSON.stringify(json)}`).toEqual([])
      walk(schema, json)
      return json
    }

    const { endpoint } = await call("endpoints.create", "POST", "/endpoints", create)
    await call("endpoints.create", "POST", "/endpoints", create)
    const at = `/endpoints/${endpoint.id}`
    await call("endpoints.get", "GET", at, undefined, endpoint.id)
    await call("endpoints.list", "GET", "/endpoints?limit=1")
    await call("endpoints.update", "PATCH", at, { description: "d" }, endpoint.id)
    await call("endpoints.rotate-secret", "POST", `${at}/rotate-secret`, {}, endpoint.id)
    answers.push(500, 0)
    const sent = await call("endpoints.test", "POST", `${at}/test`, undefined, endpoint.id)
    await run()
    await run()
    await call("deliveries.list", "GET", `/deliveries?endpointId=${endpoint.id}&limit=1`)
    await call("deliveries.get", "GET", `/deliveries/${sent.id}`, undefined, sent.id)
    await call("deliveries.replay", "POST", `/deliveries/${sent.id}/replay`, undefined, sent.id)
    await call("deliveries.replay-range", "POST", "/deliveries/replay-range", { endpointId: endpoint.id, from: "2000-01-01T00:00:00Z", to: "2999-01-01T00:00:00Z" })
    await call("endpoints.pause", "POST", `${at}/pause`, undefined, endpoint.id)
    await call("endpoints.resume", "POST", `${at}/resume`, undefined, endpoint.id)
    await call("endpoints.delete", "DELETE", at, undefined, endpoint.id)

    expect([...declared].filter((entry) => !seen.has(entry))).toEqual([])
  })

  it("documents every action with a binding and a contract that agree", () => {
    const contracts = Object.values(webhookRouteContracts())
    const bindings = webhookRouteBindings({ scopeResolution: { kind: "fixed", scope: { kind: "platform", platformKey: "p" } } })
    expect(contracts.map((contract) => contract.routeKey).sort()).toEqual(WEBHOOK_ACTIONS.map(webhookOperationKey).sort())
    const document = generateOpenApiDocument({ resources: [], operations: contracts.map((contract) => ({ contract, binding: bindings[contract.routeKey!]! })) }, { title: "t", version: "1", securitySchemes: { bearer: { type: "http", scheme: "bearer" } } })
    expect(Object.values(document.paths as Record<string, object>).flatMap((path) => Object.keys(path))).toHaveLength(WEBHOOK_ACTIONS.length)
  })
})

describe("webhook management with an API key of unrelated scopes", () => {
  it("refuses every route, reads and replays included, although the authorizer allows", async () => {
    const { handlers, request } = setup({ session: await unrelatedKeySession({ kind: "tenant", tenantId: "t1" }) })
    for (const contract of Object.values(webhookRouteContracts())) {
      const action = contract.routeKey!.replace("xonava.webhooks.", "") as WebhookAction
      const path = contract.path.replace("/webhooks", "").replace("{id}", "whe_1")
      const range = { endpointId: "whe_1", from: "2026-01-01T00:00:00.000Z", to: "2026-01-02T00:00:00.000Z" }
      const body = action === "endpoints.create" ? create : action === "deliveries.replay-range" ? range : {}
      const query = action === "deliveries.list" ? "?endpointId=whe_1" : ""
      const response = await handlers[action](request(contract.method, `${path}${query}`, contract.method === "GET" ? undefined : body), { id: "whe_1" })
      expect([action, response.status, ((await response.json()) as { code?: string }).code]).toEqual([action, 403, "CAPABILITY_REQUIRED"])
    }
  })
})

describe("the typed client over the handlers", () => {
  it("manages endpoints and deliveries through the route contracts", async () => {
    const t = setup()
    const contracts = webhookRouteContracts()
    const client = createOperationClient(contracts, {
      baseUrl: "https://example.test",
      fetch: async (input, init) => {
        const sent = new Request(input as string, init)
        const url = new URL(sent.url)
        const action = (Object.keys(contracts) as WebhookAction[]).find((name) => contracts[name].method === sent.method && new RegExp(`^${contracts[name].path.replace("{id}", "[^/]+")}$`).test(url.pathname))!
        const id = contracts[action].path.includes("{id}") ? url.pathname.split("/")[3]! : undefined
        const body = sent.method === "GET" ? "" : await sent.text()
        return t.handlers[action](t.request(sent.method, `${url.pathname.replace("/webhooks", "")}${url.search}`, body === "" ? undefined : JSON.parse(body)), id === undefined ? {} : { id })
      },
    })
    const created = await client["endpoints.create"]({ body: create })
    if (!created.ok) throw new Error(created.error.code)
    const params = { id: created.data.endpoint.id }
    expect((await client["endpoints.get"]({ params })).ok).toBe(true)
    expect((await client["endpoints.list"]({ query: { limit: 1 } })).ok).toBe(true)
    expect((await client["endpoints.update"]({ params, body: { description: "d" } })).ok).toBe(true)
    const tested = await client["endpoints.test"]({ params })
    if (!tested.ok) throw new Error(tested.error.code)
    const listed = await client["deliveries.list"]({ query: { endpointId: params.id } })
    if (!listed.ok) throw new Error(listed.error.code)
    expect(listed.data.rows.map((row) => row.id)).toEqual([tested.data.id])
    expect((await client["endpoints.delete"]({ params })).ok).toBe(true)
    expectTypeOf<Parameters<(typeof client)["endpoints.create"]>[0]>().not.toBeAny()
    expectTypeOf<Parameters<(typeof client)["endpoints.create"]>[0]["body"]["url"]>().toEqualTypeOf<string>()
    expectTypeOf(created.data).not.toBeAny()
    expectTypeOf(created.data).not.toBeUnknown()
    expectTypeOf(created.data.secret).toEqualTypeOf<string>()
  })
})
