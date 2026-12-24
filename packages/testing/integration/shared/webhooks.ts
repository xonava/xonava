import { readFileSync } from "node:fs"
import { describe, expect, it } from "vitest"
import { encodeExecutionScopeId, freezeRequestContext, type RequestContext } from "@xonava/core/domain"
import { createFieldEncryption } from "@xonava/core/encryption"
import { createEventEnvelope } from "@xonava/core/events"
import { createJobRegistry, dispatchDueJobs, type JobStore } from "@xonava/core/execution"
import { createOperationContext } from "@xonava/core/operation"
import type { IdempotencyPort } from "@xonava/core/events"
import type { PersistenceProvider } from "@xonava/core/persistence"
import { createUnrestrictedMutationPlan, durableProvenanceFromRequest } from "@xonava/core/security"
import { generateWebhookSecret, signWebhook, standardWebhookVerifier, webhookOperationKey, type WebhookAction, type WebhookSendRequest, type WebhookStore } from "@xonava/core/webhooks"
import { runWebhookStoreContractTests } from "../../src/contracts/webhook-store"
import { composeBillingReceiver, composeWebhooks } from "./webhooksGuideExample.js"

export interface WebhookDriver {
  readonly label: string
  store(): WebhookStore
  jobs(): JobStore
  persistence(): PersistenceProvider
  auditSinkFactory(): never
  /** The adapter's real idempotency store, which the inbound receiver commits its receipt with. */
  idempotency(): IdempotencyPort<unknown>
  /** Columns an operator mutation plan must list on this database. */
  readonly writableFields?: ReadonlySet<string>
  auditRows(action: string, resourceId: string): Promise<number>
  /** Makes every audit insert fail. Given where management commits one batch, to prove the write goes with it. */
  setAuditFault?(armed: boolean): Promise<void>
}

let sequence = 0
const unique = (prefix: string): string => `${prefix}-${Date.now().toString(36)}-${(sequence++).toString(36)}`

function requestFor(tenantId: string, operationKey: string): RequestContext {
  const scope = { kind: "tenant", tenantId } as const
  const scopeId = encodeExecutionScopeId(scope)
  const issuedAt = new Date(Date.now() - 1000).toISOString()
  const actor = { id: "user-1", kind: "human", authentication: { kind: "authenticated", method: "session", authenticatedAt: issuedAt } } as const
  const identity = { actor, subject: actor }
  return freezeRequestContext({
    requestId: unique("req"), correlationId: "corr-1", identity, scope, scopeId,
    authority: { identity, correlationId: "corr-1", grant: { grantId: "grant-1", source: { kind: "route", routeKey: operationKey }, target: { scope, scopeId }, purpose: "webhooks", reason: "test", issuedAt, policy: { policyKey: "p", policyVersion: 1, policyDigest: "d", evaluatedAt: issuedAt, authorizationModel: "snapshot" }, delegationChain: [], impersonation: { kind: "none" } } },
    route: { routeKey: operationKey, operationKey, definitionVersion: 1 }, signal: new AbortController().signal,
  })
}

export function defineWebhookScenarios(driver: WebhookDriver): void {
  runWebhookStoreContractTests({ name: driver.label, create: () => driver.store() })

  describe(`${driver.label} webhooks on the real stores`, () => {
    it("is the composition the guide shows", () => {
      const guide = readFileSync(new URL("../../../../docs/guides/webhooks.md", import.meta.url), "utf8")
      expect(guide).toContain("```ts\n" + readFileSync(new URL("./webhooksGuideExample.ts", import.meta.url), "utf8") + "```")
    })

    const key = crypto.getRandomValues(new Uint8Array(32))
    const parts = (sent: WebhookSendRequest[], answers: number[] = [], delayMs = 0) => ({
      store: driver.store(), jobs: driver.jobs(),
      encryption: createFieldEncryption({ keys: { currentKey: async () => ({ id: "k1", material: key }), keyById: async () => ({ id: "k1", material: key }) } as never }),
      transport: { async send(request) { sent.push(request); await new Promise((resolve) => setTimeout(resolve, delayMs)); return { status: answers.shift() ?? 200 } } },
      environment: createOperationContext({ persistence: driver.persistence(), runtimeCapabilities: { deferredExecution: false, cache: false }, auditSinkFactory: driver.auditSinkFactory() }),
      system: ({ tenantId, operationKey }) => requestFor(tenantId, operationKey),
      authorize: ({ action, operation }) => {
        if (/\.(get|list)$/.test(action)) return { allowed: true }
        const request = operation.request!
        return { allowed: true, plan: createUnrestrictedMutationPlan({ identity: request.identity, scope: request.scope, writableFields: driver.writableFields ?? new Set<string>() }) }
      },
      policy: { delayMs: 1, backoffMultiplier: 1 },
    }) satisfies Parameters<typeof composeWebhooks>[0]
    const build = (...args: Parameters<typeof parts>) => composeWebhooks(parts(...args))
    const call = (webhooks: ReturnType<typeof build>, tenantId: string, action: WebhookAction, input: unknown) => webhooks.run(action, input, { request: requestFor(tenantId, webhookOperationKey(action)) }) as Promise<any>
    const envelope = (tenantId: string, messageId: string) => {
      const request = requestFor(tenantId, "orders.create")
      return createEventEnvelope({ messageId, eventType: "order.created", payloadVersion: 1, occurredAt: new Date().toISOString(), scope: request.scope, correlationId: "corr-1", producer: { service: "svc" }, provenance: durableProvenanceFromRequest(request), payload: { id: "o1" } })
    }
    const worker = (webhooks: ReturnType<typeof build>, tenantId: string, workerId: string) => {
      const registry = createJobRegistry()
      registry.register(webhooks.jobDefinition)
      return dispatchDueJobs({ store: driver.jobs(), registry, workerId, leaseDurationMs: 30_000, claimLimit: 50, requester: { scope: "tenant", tenantId, actorId: workerId } })
    }

    it("delivers through the job store, audited, once per endpoint and event, with two workers", async () => {
      const sent: WebhookSendRequest[] = []
      const webhooks = build(sent, [], 20)
      const tenant = unique("t")
      const { endpoint, secret } = await call(webhooks, tenant, "endpoints.create", { url: "https://example.com/hook", eventTypes: ["order.created"] })
      expect(await driver.auditRows("webhooks.endpoints.create", endpoint.id)).toBe(1)
      const events = [envelope(tenant, unique("m")), envelope(tenant, unique("m")), envelope(tenant, unique("m"))]
      for (const event of [...events, ...events]) await webhooks.publisher.publish(event)
      await Promise.all([worker(webhooks, tenant, "w1"), worker(webhooks, tenant, "w2")])
      expect(sent).toHaveLength(3)
      expect(new Set(sent.map((request) => request.headers["webhook-id"])).size).toBe(3)
      for (const request of sent) expect(standardWebhookVerifier.verify({ headers: new Headers(request.headers), body: new TextEncoder().encode(request.body), secrets: [secret], now: new Date(), toleranceSeconds: 300 })).not.toBeNull()
      const { rows } = await call(webhooks, tenant, "deliveries.list", { endpointId: endpoint.id })
      expect(rows.map((row: { status: string }) => row.status)).toEqual(["succeeded", "succeeded", "succeeded"])
    })

    it("retries through the job store until it succeeds, then replays", async () => {
      const sent: WebhookSendRequest[] = []
      const webhooks = build(sent, [500, 500])
      const tenant = unique("t")
      const { endpoint } = await call(webhooks, tenant, "endpoints.create", { url: "https://example.com/hook", eventTypes: ["order.created"] })
      await webhooks.publisher.publish(envelope(tenant, unique("m")))
      for (let tick = 0; tick < 5 && sent.length < 3; tick++) {
        await worker(webhooks, tenant, "w1")
        await new Promise((resolve) => setTimeout(resolve, 20))
      }
      expect(sent).toHaveLength(3)
      const [row] = (await call(webhooks, tenant, "deliveries.list", { endpointId: endpoint.id })).rows
      expect(row).toMatchObject({ status: "succeeded", attempts: 3 })
      await call(webhooks, tenant, "deliveries.replay", { id: row.id })
      await worker(webhooks, tenant, "w1")
      expect(sent).toHaveLength(4)
      expect(await driver.auditRows("webhooks.deliveries.replay", row.id)).toBe(1)
    })

    it("pauses after consecutive failures, audited, and rotates and deletes", async () => {
      const sent: WebhookSendRequest[] = []
      const webhooks = build(sent, [410])
      const tenant = unique("t")
      const { endpoint } = await call(webhooks, tenant, "endpoints.create", { url: "https://example.com/hook", eventTypes: ["order.created"] })
      await webhooks.publisher.publish(envelope(tenant, unique("m")))
      await worker(webhooks, tenant, "w1")
      expect(await call(webhooks, tenant, "endpoints.get", { id: endpoint.id })).toMatchObject({ status: "disabled" })
      expect(await driver.auditRows("webhooks.endpoints.auto-disable", endpoint.id)).toBe(1)
      expect((await call(webhooks, tenant, "endpoints.rotate-secret", { id: endpoint.id })).endpoint.signingSecrets).toBe(2)
      await expect(call(webhooks, unique("t"), "endpoints.delete", { id: endpoint.id })).rejects.toThrow(/not found/)
      await call(webhooks, tenant, "endpoints.delete", { id: endpoint.id })
      expect((await call(webhooks, tenant, "endpoints.list", {})).rows).toEqual([])
    })

    it.runIf(driver.setAuditFault !== undefined)("changes nothing when the audit insert of the batch fails, auto-stop included", async () => {
      const sent: WebhookSendRequest[] = []
      const webhooks = build(sent, [410])
      const tenant = unique("t")
      const input = { url: "https://example.com/hook", eventTypes: ["order.created"] }
      const { endpoint } = await call(webhooks, tenant, "endpoints.create", input)
      const before = await driver.store().getEndpoint(tenant, endpoint.id)
      await webhooks.publisher.publish(envelope(tenant, unique("m")))
      await driver.setAuditFault!(true)
      try {
        for (const [action, args] of [["endpoints.create", input], ["endpoints.update", { id: endpoint.id, description: "new" }], ["endpoints.rotate-secret", { id: endpoint.id }], ["endpoints.delete", { id: endpoint.id }]] as const) {
          await expect(call(webhooks, tenant, action, args), action).rejects.toThrow()
        }
        await worker(webhooks, tenant, "w1")
        expect(sent).toHaveLength(1)
        expect(await driver.store().getEndpoint(tenant, endpoint.id)).toEqual({ ...before, consecutiveFailures: 1 })
        expect(await driver.store().listEndpoints(tenant, { limit: 10 })).toHaveLength(1)
      } finally {
        await driver.setAuditFault!(false)
      }
    })

    it.runIf(driver.setAuditFault !== undefined)("refuses a batch built on a version that moved", async () => {
      const webhooks = build([])
      const tenant = unique("t")
      const { endpoint } = await call(webhooks, tenant, "endpoints.create", { url: "https://example.com/hook", eventTypes: ["order.created"] })
      const stale = (await driver.store().getEndpoint(tenant, endpoint.id))!
      await call(webhooks, tenant, "endpoints.pause", { id: endpoint.id })
      const late = composeWebhooks({ ...parts([]), store: { ...driver.store(), getEndpoint: async () => stale } })
      await expect(call(late, tenant, "endpoints.update", { id: endpoint.id, description: "lost" })).rejects.toThrow()
      expect(await call(webhooks, tenant, "endpoints.get", { id: endpoint.id })).toMatchObject({ description: "", status: "paused" })
      expect(await driver.auditRows("webhooks.endpoints.update", endpoint.id)).toBe(0)
    })

    it("receives a message once on the real idempotency store, and lets a failed one be retried", async () => {
      const secret = generateWebhookSecret()
      const tenant = unique("t")
      let failures = 1
      const handled: string[] = []
      const run = (messageId: string) => {
        if (messageId.startsWith("bad") && failures-- > 0) throw new Error("handler failed")
        handled.push(messageId)
        return { ok: true }
      }
      // A store that commits its receipt in a batch (D1) takes an atomic-batch operation; the others a transaction.
      const batch = "createCommitBatchItem" in (driver.idempotency() as object)
      const receiver = composeBillingReceiver({
        secrets: () => [secret], idempotency: driver.idempotency(),
        environment: createOperationContext({ persistence: driver.persistence(), runtimeCapabilities: { deferredExecution: false, cache: false }, auditSinkFactory: driver.auditSinkFactory() }),
        identity: ({ operationKey }) => requestFor(tenant, operationKey),
        operation: {
          key: "billing.receive", kind: "mutation", idempotency: { mode: "forbidden" },
          authorization: { authorize: async ({ operation }: { operation: { request?: RequestContext } }) => ({ allowed: true, plan: createUnrestrictedMutationPlan({ identity: operation.request!.identity, scope: operation.request!.scope, writableFields: driver.writableFields ?? new Set<string>() }) }) },
          execute: ({ input }: { input: { messageId: string } }) => run(input.messageId),
          ...(batch
            ? { atomicity: { kind: "standard", mode: "required" }, atomicBatch: { commands: "semantic", prepare: async ({ input }: { input: { messageId: string } }) => ({ commands: [], result: run(input.messageId) }) } }
            : { atomicity: { kind: "standard", mode: "required" } }),
        } as never,
      })
      const send = (messageId: string) => {
        const body = '{"invoice":"i1"}'
        return receiver.receive(new Request("https://app.example/hooks", { method: "POST", headers: signWebhook({ id: messageId, timestamp: Math.floor(Date.now() / 1000), body, secrets: [secret] }), body })).then((response) => response.status)
      }
      const once = unique("msg")
      const concurrent = await Promise.all([send(once), send(once), send(once)])
      expect(concurrent.filter((status) => status !== 200 && status !== 409)).toEqual([])
      expect(await send(once)).toBe(200)
      expect(handled).toEqual([once])
      const failing = `bad-${unique("msg")}`
      expect(await send(failing)).toBe(500)
      expect(await send(failing)).toBe(200)
      expect(await send(failing)).toBe(200)
      expect(handled).toEqual([once, failing])
    })
  })
}
