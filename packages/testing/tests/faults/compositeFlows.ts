import { getTableColumns } from "drizzle-orm"
import { createInMemoryLiveBus } from "@xonava/core/live"
import { createApprovalHandlers } from "@xonava/adapters/http"
import { createDrizzleD1IdempotencyStore, createDrizzleD1WebhookStore, DrizzleD1JobProgressStore, registerD1ApprovalEntities, registerWebhookEntities } from "@xonava/adapters/drizzle-d1"
import { createApprovalService } from "@xonava/core/approval"
import { bindAbacSecurityDigest, encodeExecutionScopeId, freezeRequestContext, type RequestContext } from "@xonava/core/domain"
import { createFieldEncryption } from "@xonava/core/encryption"
import { createEventEnvelope } from "@xonava/core/events"
import { createJobRegistry, dispatchDueJobs } from "@xonava/core/execution"
import { createOperation, createOperationContext } from "@xonava/core/operation"
import { checkCommand, updateCommand, type PersistenceProvider } from "@xonava/core/persistence"
import { createUnrestrictedMutationPlan } from "@xonava/core/security"
import { signWebhook, webhookOperationKey } from "@xonava/core/webhooks"
import { InMemoryObjectStore } from "../../../adapters/src/storage/inMemoryObjectStore"
import { allowAllModuleFacts, canonicalRequestNormalization, trustedSession } from "../../../adapters/src/http/__tests__/canonicalRequest"
import { allowUnrestricted } from "../../integration/shared/allowUnrestricted"
import { bulkApp, bulkItemDescriptor } from "../../integration/shared/bulk"
import { provenanceFor } from "../../integration/shared/executionAuthority"
import { composeBillingReceiver, composeWebhooks } from "../../integration/shared/webhooksGuideExample"
import type { Flow } from "./explore"
import { bulkItems, httpOutcome, ITEM, ITEM_ID, itemBundle, itemWorld, tables, TENANT, type Commit, type Item, type ItemWorld } from "./itemWorld"
import { START } from "./time"
import { itemJobs, WORKER } from "./workerFlows"

const SCOPE = { kind: "tenant", tenantId: TENANT } as const
const COMMITS: readonly Commit[] = ["batch", "transaction"]
const ATOMIC_AUDIT = { auditGuarantee: "atomic", required: true, includeValues: true }

/** The request context of `actorId` for one operation. */
export function requestOf(actorId: string, operationKey: string): RequestContext {
  const scopeId = encodeExecutionScopeId(SCOPE)
  const issuedAt = new Date(START).toISOString()
  const actor = { id: actorId, kind: "human", authentication: { kind: "authenticated", method: "session", authenticatedAt: issuedAt } } as const
  const identity = { actor, subject: actor }
  return freezeRequestContext({
    requestId: "request-1", correlationId: "corr-1", identity, scope: SCOPE, scopeId,
    authority: { identity, correlationId: "corr-1", grant: { grantId: "grant-1", source: { kind: "route", routeKey: operationKey }, target: { scope: SCOPE, scopeId }, purpose: "faults", reason: "test", issuedAt, policy: { policyKey: "p", policyVersion: 1, policyDigest: "d", evaluatedAt: issuedAt, authorizationModel: "snapshot" }, delegationChain: [], impersonation: { kind: "none" } } },
    route: { routeKey: operationKey, operationKey, definitionVersion: 1 }, signal: new AbortController().signal,
  })
}

export const unrestricted = (request: RequestContext, ...fields: string[]) => createUnrestrictedMutationPlan({ identity: request.identity, scope: request.scope, writableFields: new Set(fields) })
const environmentOf = (world: ItemWorld, request?: RequestContext) => createOperationContext({
  persistence: world.persistence, runtimeCapabilities: { deferredExecution: false, cache: false }, auditSinkFactory: { create: () => world.auditSink() } as never,
  telemetry: world.telemetry, tracing: world.tracing, ...(request === undefined ? {} : { request }),
})

/** Sending one event to one endpoint: the job, the request to the endpoint and the record of the attempt. */
const webhookDelivery: Flow = {
  name: "webhook delivery",
  retries: 2,
  world: async (recorder) => {
    const world = await itemWorld(recorder, { audit: ATOMIC_AUDIT, register: (registry) => { registerWebhookEntities(registry, tables) } })
    const rawStore = createDrizzleD1WebhookStore(world.database.db)
    const rawJobs = itemJobs(world)
    // The endpoint knows the messages it has: delivery is at least once.
    const received = new Set<string>()
    const key = { id: "k1", material: new Uint8Array(32).fill(7) }
    const webhooks = composeWebhooks({
      store: recorder.wrap(rawStore, { name: "webhooks", ports: ["WebhookStore"] }), jobs: recorder.wrap(rawJobs, { name: "jobs", ports: ["JobStore"] }),
      encryption: createFieldEncryption({ keys: { currentKey: () => Promise.resolve(key), keyById: () => Promise.resolve(key) } as never }),
      transport: recorder.wrap({ send: (request: { headers: Record<string, string> }) => { received.add(request.headers["webhook-id"]!); return Promise.resolve({ status: 200 }) } }, { name: "transport", ports: ["WebhookTransport"] }) as never,
      environment: environmentOf(world),
      system: ({ operationKey }) => requestOf("system", operationKey),
      authorize: ({ operation }) => ({ allowed: true, plan: unrestricted(operation.request!) }),
      policy: { delayMs: 1_000, backoffMultiplier: 1 },
    })
    const manage = (action: "endpoints.create", input: unknown) => webhooks.run(action, input as never, { request: requestOf("amy", webhookOperationKey(action)) } as never)
    await manage("endpoints.create", { url: "https://receiver.test/hook", eventTypes: ["order.created"] })
    await webhooks.publisher.publish(createEventEnvelope({ messageId: "message-1", eventType: "order.created", payloadVersion: 1, occurredAt: new Date(START).toISOString(), scope: SCOPE, correlationId: "corr-amy", producer: { service: "faults" }, provenance: provenanceFor(SCOPE, "amy"), payload: { id: "order-1" } }))
    const registry = createJobRegistry()
    registry.register(webhooks.jobDefinition)
    const jobs = recorder.wrap(rawJobs, { name: "jobs", ports: ["JobStore"] })
    const succeeded = () => world.database.rows("SELECT status FROM webhook_deliveries").map((row) => row.status).join() === "succeeded"
    return {
      act: async () => {
        await dispatchDueJobs({ store: jobs, registry, workerId: "worker-1", leaseDurationMs: 30_000, claimLimit: 1, requester: WORKER, telemetry: world.telemetry, metrics: world.metrics, tracing: world.tracing })
        return { ok: succeeded(), answer: succeeded() }
      },
      state: () => Promise.resolve([["received", received.size], ["delivery", succeeded()]]),
      crash: world.crash,
    }
  },
}

const HOOK_SECRET = `whsec_${Buffer.alloc(32, 1).toString("base64")}`

/** A signed message of a sender that sends it again until it gets a 200. */
const webhookReceipt = (commit: Commit): Flow => ({
  name: `webhook receipt (${commit})`,
  world: async (recorder) => {
    const world = await itemWorld(recorder, { commit, audit: ATOMIC_AUDIT })
    await world.insertItem()
    const receiver = composeBillingReceiver({
      secrets: () => [HOOK_SECRET], idempotency: world.receipts, environment: environmentOf(world), identity: ({ operationKey }) => requestOf("billing", operationKey),
      operation: createOperation<never, unknown>({
        key: "items.paid", kind: "mutation", idempotency: { mode: "required" }, authorization: allowUnrestricted("name", "version"),
        audit: { action: "item.paid", resourceType: "item", auditGuarantee: "atomic", resolveResourceId: () => ITEM_ID },
        atomicity: { kind: "standard", mode: "required" },
        execute: async ({ operation }: { operation: { persistence: PersistenceProvider } }) => {
          const current = (await operation.persistence.repository<Item, string>(ITEM).findById(ITEM_ID))!
          await operation.persistence.repository<Item, string>(ITEM).update(ITEM_ID, { name: `${current.name}, paid` }, { optimisticConcurrency: { expectedVersion: current.version } })
        },
        atomicBatch: { commands: "semantic", prepare: () => ({ commands: [updateCommand({ entity: ITEM, id: ITEM_ID, values: { name: "one, paid" } })], result: null }) },
      } as never).definition as never,
    })
    return {
      act: async () => {
        const body = JSON.stringify({ item: ITEM_ID })
        const headers = signWebhook({ id: "message-1", timestamp: Math.floor(Date.now() / 1000), body, secrets: [HOOK_SECRET] })
        const outcome = await httpOutcome(await receiver.receive(new Request("https://faults.test/hooks/billing", { method: "POST", body, headers: { "content-type": "application/json", ...headers } })))
        // "handled" and "duplicate" both tell the sender to stop.
        return { ...outcome, answer: (outcome.answer as { status: number }).status }
      },
      state: () => Promise.resolve([["work", world.committed()]]),
      crash: world.crash,
    }
  },
})

/** One approved change is applied, by the handler of the approval service. */
const approval = (commit: Commit): Flow => ({
  name: `approval applied (${commit})`,
  world: async (recorder) => {
    const world = await itemWorld(recorder, { commit, audit: ATOMIC_AUDIT, live: () => createInMemoryLiveBus(), register: (registry) => { registerD1ApprovalEntities(registry, tables) } })
    await world.insertItem()
    const { service, handlers } = approvals(world)
    const as = (actorId: string) => environmentOf(world, requestOf(actorId, "approvals"))
    const proposal = await service.propose(as("actor-1"), { operationKey: "items.name", input: { name: "two" } })
    await service.approve(as("bob"), { approvalId: proposal.id, inputDigest: proposal.inputDigest })
    return {
      act: async () => httpOutcome(await handlers.apply(
        new Request(`https://faults.test/approvals/${proposal.id}/apply`, { method: "POST", body: JSON.stringify({ inputDigest: proposal.inputDigest }), headers: { "content-type": "application/json", "idempotency-key": "apply-1" } }),
        { params: Promise.resolve({ id: proposal.id }) },
      )),
      state: () => Promise.resolve([["work", { ...world.committed(), proposals: world.database.rows("SELECT status FROM approval_proposals") }]]),
      crash: world.crash,
    }
  },
})

function approvals(world: ItemWorld) {
  const input = { parse: (value: unknown) => ({ ...(value as { name: string }) }), parseAsync: (value: unknown) => Promise.resolve({ ...(value as { name: string }) }) }
  const rename = createOperation<{ name: string }, unknown>({
    key: "items.name", kind: "mutation", idempotency: { mode: "required" }, atomicity: { kind: "standard", mode: "required" },
    authorization: { authorize: ({ operation }: { operation: { request?: RequestContext } }) => Promise.resolve({ allowed: true, plan: unrestricted(operation.request!, "name", "version") }) },
    audit: { action: "item.name", resourceType: "item", auditGuarantee: "atomic", resolveResourceId: () => ITEM_ID },
    approval: {
      requiredApprovals: 1, expiresInMs: 86_400_000, definitionVersion: 1, input,
      capture: async ({ operation }: { operation: { persistence: PersistenceProvider } }) => ({ resourceType: "item", resourceId: ITEM_ID, version: (await operation.persistence.repository<Item, string>(ITEM).findById(ITEM_ID))!.version }),
      batchGuard: ({ target }: { target: { version?: unknown } }) => [checkCommand({ entity: ITEM, id: ITEM_ID, expectedVersion: target.version as number })],
    },
    execute: async ({ operation, input: { name } }: { operation: { persistence: PersistenceProvider }; input: { name: string } }) => {
      await operation.persistence.repository<Item, string>(ITEM).update(ITEM_ID, { name }, { optimisticConcurrency: { expectedVersion: 1 } })
      return { name }
    },
    atomicBatch: { commands: "semantic", prepare: ({ input: { name } }: { input: { name: string } }) => ({ commands: [updateCommand({ entity: ITEM, id: ITEM_ID, values: { name } })], result: { name } }) },
  } as never).definition
  const service = createApprovalService({
    operations: [rename], authorize: () => true,
    resolveIdentity: ({ identity }) => ({ request: requestOf(identity.actor.id, "items.name"), enforceAbac: { enforce: () => undefined } }),
  })
  const base = canonicalRequestNormalization(trustedSession(SCOPE), "approvals")
  const names = ["propose", "approve", "reject", "withdraw", "apply", "get", "list"]
  const bindings = Object.fromEntries(names.map((name) => [`approvals.${name}`, Object.freeze({ ...base.routeBindings[name === "get" || name === "list" ? "list" : "update"], routeKey: `approvals.${name}`, method: name === "get" || name === "list" ? "GET" : "POST", operationKey: `approvals.${name}` })]))
  const handlers = createApprovalHandlers({
    ...world.runtime, runtimeCapabilities: world.runtime.runtimeCapabilities!, service, skipCapabilityCheck: true,
    adapterDeps: {
      ...world.runtime.adapterDeps,
      resolveModuleAuthorizationFacts: (args) => ({ ...allowAllModuleFacts(args), enabledModuleActions: { approvals: [...names, "read", "manage"] } }),
      resolveAbacBundle: async ({ moduleKey }) => {
        const { securityDigest: _digest, ...bundle } = await itemBundle(moduleKey) as unknown as { securityDigest?: string; policies: { payload: { actions: string[] } }[] }
        return bindAbacSecurityDigest({ ...bundle, policies: bundle.policies.map((policy) => ({ ...policy, payload: { ...policy.payload, actions: [...names, "read", "manage"] } })) } as never)
      },
    },
    requestNormalization: { ...base, routeBindings: Object.freeze(bindings) } as never,
    liveEntities: { item: world.entity as never },
    auditSinkFactory: () => world.auditSink(),
  })
  return { service, handlers }
}

/** The worker imports the rows of an uploaded file, two at a time. */
const bulkImport: Flow = {
  name: "bulk import chunk",
  retries: 3,
  world: async (recorder) => {
    const world = await itemWorld(recorder, { audit: ATOMIC_AUDIT, live: () => createInMemoryLiveBus(), register: (registry) => { registry.register(bulkItemDescriptor, bulkItems, getTableColumns(bulkItems) as never) } })
    const rawJobs = itemJobs(world)
    const jobs = recorder.wrap(rawJobs, { name: "jobs", ports: ["JobStore"] })
    const progress = recorder.wrap(new DrizzleD1JobProgressStore(world.database.binding as never, { jobColumns: getTableColumns(tables.jobs) as never }), { name: "progress", ports: ["JobProgressPort"] })
    const objects = recorder.wrap(new InMemoryObjectStore(), { name: "objects", ports: ["ObjectStore"] })
    const receipts = recorder.wrap(createDrizzleD1IdempotencyStore<unknown>(world.database.db as never, tables.idempotencyReceipts), { name: "idempotency", ports: ["AtomicBatchIdempotencyPort"] })
    const app = bulkApp({ provider: () => world.persistence, idempotencyPort: (() => receipts) as never, jobs: () => jobs, progress: () => progress, reset: () => Promise.resolve() }, { audit: ATOMIC_AUDIT, stores: { objects } })
    const jobId = await app.start(await app.upload("sku,name,qty,owner\na,Ann,1,amy\nb,Bob,2,amy\nc,Cat,3,amy\n"))
    return {
      act: async () => {
        await app.run()
        const status = (await rawJobs.getById({ id: jobId, requester: WORKER }))!.status
        return { ok: status === "succeeded", answer: status }
      },
      state: () => {
        const rows = world.database.rows("SELECT sku, name, qty FROM bulk_items ORDER BY sku")
        const audited = world.database.rows("SELECT count(*) AS n FROM audit_records WHERE action LIKE '%create%'")[0]!.n
        // Each row commits with its audit record.
        return Promise.resolve([...["a", "b", "c"].map((sku) => [`row ${sku}`, rows.filter((row) => row.sku === sku)] as const), ["audited rows", audited === rows.length], ["job", world.database.rows("SELECT status = 'succeeded' AS done FROM jobs")[0]!.done]])
      },
      crash: world.crash,
    }
  },
}

export const compositeFlows: readonly Flow[] = [webhookDelivery, ...COMMITS.map(webhookReceipt), ...COMMITS.map(approval), bulkImport]
