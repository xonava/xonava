import { describe, expect, it } from "vitest"
import { encodeExecutionScopeId, freezeRequestContext } from "@xonava/core/domain"
import { createFieldEncryption } from "@xonava/core/encryption"
import { createOperationContext } from "@xonava/core/operation"
import { createUnrestrictedMutationPlan } from "@xonava/core/security"
import { createInMemoryWebhookStore, createWebhooks, webhookOperationKey, WEBHOOK_ACTIONS } from "@xonava/core/webhooks"
import { createInMemorySemanticBatchProvider } from "@xonava/testing"
import { generateOpenApiDocument } from "../../openapi"
import { createWebhookHttpHandlers, webhookRouteBindings, webhookRouteContracts } from "../webhooks"
import { canonicalRequestNormalization, trustedSession } from "./canonicalRequest"

function setup(options: { allow?: boolean; csrf?: () => void } = {}) {
  const scope = { kind: "tenant", tenantId: "t1" } as const
  const key = crypto.getRandomValues(new Uint8Array(32))
  const persistence = createInMemorySemanticBatchProvider()
  const webhooks = createWebhooks({
    store: createInMemoryWebhookStore(),
    jobs: { enqueue: async () => ({}) } as never,
    encryption: createFieldEncryption({ keys: { currentKey: async () => ({ id: "k1", material: key }), keyById: async () => ({ id: "k1", material: key }) } as never }),
    transport: { send: async () => ({ status: 200 }) },
    events: [{ type: "order.created", project: () => ({}) }],
    environment: createOperationContext({ persistence, runtimeCapabilities: { deferredExecution: false, cache: false } }),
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
  const base = canonicalRequestNormalization(trustedSession(scope))
  const handlers = createWebhookHttpHandlers({
    webhooks,
    normalization: { ...base, routeBindings: { ...base.routeBindings, ...webhookRouteBindings({ scopeResolution: { kind: "fixed", scope } }) } },
    adapterDeps: { assertValidCsrf: options.csrf ?? (() => undefined) },
  })
  const request = (method: string, path: string, body?: unknown) => new Request(`https://app.example/webhooks${path}`, { method, ...(body === undefined ? {} : { headers: { "content-type": "application/json" }, body: typeof body === "string" ? body : JSON.stringify(body) }) })
  return { handlers, request }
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

  it("documents every action with a binding and a contract that agree", () => {
    const contracts = webhookRouteContracts()
    const bindings = webhookRouteBindings({ scopeResolution: { kind: "fixed", scope: { kind: "platform", platformKey: "p" } } })
    expect(contracts.map((contract) => contract.routeKey).sort()).toEqual(WEBHOOK_ACTIONS.map(webhookOperationKey).sort())
    const document = generateOpenApiDocument({ resources: [], operations: contracts.map((contract) => ({ contract, binding: bindings[contract.routeKey!]! })) }, { title: "t", version: "1", securitySchemes: { bearer: { type: "http", scheme: "bearer" } } })
    expect(Object.values(document.paths as Record<string, object>).flatMap((path) => Object.keys(path))).toHaveLength(WEBHOOK_ACTIONS.length)
  })
})
