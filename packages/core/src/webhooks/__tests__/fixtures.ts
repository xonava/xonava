import { freezeRequestContext, type RequestContext } from "../../domain/requestContext"
import { encodeExecutionScopeId as scopeIdOf } from "../../domain"
import { createFieldEncryption } from "../../encryption/fieldEncryption"
import type { AuditRecord } from "../../events/durability/audit"
import { createEventEnvelope, type EventEnvelope } from "../../events/eventEnvelope"
import type { EnqueueJobArgs, JobStore, JobExecution } from "../../execution/types"
import { createOperationContext } from "../../operation/operationContext"
import { createSemanticTestProvider } from "../../operation/__tests__/semanticBatchTestProvider"
import { transactionProvider } from "../../admin/__tests__/adminFixtures"
import { createUnrestrictedMutationPlan } from "../../security"
import type { PersistenceProvider } from "../../persistence"
import { durableProvenanceFromRequest } from "../../security/durableExecutionAuthority"
import { createInMemoryWebhookStore } from "../inMemoryStore"
import { createWebhooks, type CreateWebhooksOptions } from "../webhooks"
import { webhookOperationKey } from "../management"
import type { WebhookDeliveryRecord, WebhookEndpointRecord, WebhookSendRequest, WebhookStore } from "../types"
import type { AtomicBatchCommand } from "../../persistence/atomicBatchCommands"
import { ConflictError } from "../../domain/errors"
import { WEBHOOK_ENDPOINT_ENTITY, webhookDeliveryFromRow, webhookDeliveryRow, webhookEndpointFromRow, webhookEndpointRow } from "../records"

export function requestFor(tenantId: string, operationKey = "r", actorId = "user-1", correlationId = "corr-1"): RequestContext {
  const scope = { kind: "tenant", tenantId } as const
  const scopeId = scopeIdOf(scope)
  const issuedAt = "2029-12-31T00:00:00.000Z"
  const actor = { id: actorId, kind: "human", authentication: { kind: "authenticated", method: "session", authenticatedAt: issuedAt } } as const
  const identity = { actor, subject: actor }
  return freezeRequestContext({
    requestId: "req-1", correlationId, identity, scope, scopeId,
    authority: { identity, correlationId, grant: { grantId: "grant-1", source: { kind: "route", routeKey: "r" }, target: { scope, scopeId }, purpose: "webhooks", reason: "test", issuedAt, policy: { policyKey: "p", policyVersion: 1, policyDigest: "d", evaluatedAt: issuedAt, authorizationModel: "snapshot" }, delegationChain: [], impersonation: { kind: "none" } } },
    route: { routeKey: "r", operationKey, definitionVersion: 1 }, signal: new AbortController().signal,
  }, new Date("2030-01-01T00:00:00.000Z"))
}

/** Records enqueues and keeps the store's idempotency-key rule; `runNext` runs the delivery job as a dispatcher would. */
export function fakeQueue() {
  const jobs: EnqueueJobArgs[] = []
  const done = new Set<string>()
  const store = { enqueue: async (args: EnqueueJobArgs) => { if (!jobs.some((job) => job.job.idempotencyKey === args.job.idempotencyKey)) jobs.push(args); return {} as never } } as unknown as JobStore
  return { jobs, done, store }
}

export interface HarnessOptions {
  readonly answers?: ReadonlyArray<number | Error | { readonly status: number; readonly retryAfter?: string }>
  readonly policy?: CreateWebhooksOptions["policy"]
  /** Run management in a transaction (a store that binds) instead of an atomic batch. */
  readonly transactional?: boolean
  readonly allow?: boolean
  readonly urlPolicy?: CreateWebhooksOptions["urlPolicy"]
}

/** A semantic-batch provider that applies the webhook commands to `store`, all or none, as a database adapter would. */
export function applying(store: WebhookStore) {
  const provider = createSemanticTestProvider()
  const record = provider.executeSemanticAtomicBatch.bind(provider)
  const fault = { audit: false }
  return Object.assign(provider, {
    fault,
    async executeSemanticAtomicBatch(commands: readonly AtomicBatchCommand[]) {
      const writes: Array<() => Promise<unknown>> = []
      for (const command of commands) {
        if (command.kind === "audit") { if (fault.audit) throw new Error("audit insert failed"); continue }
        if (command.kind !== "insert" && command.kind !== "update" && command.kind !== "delete" && command.kind !== "check") continue
        const endpoints = command.entity.name === WEBHOOK_ENDPOINT_ENTITY.name
        if (command.kind === "insert") {
          writes.push(() => (endpoints ? store.insertEndpoint(webhookEndpointFromRow(command.values)) : store.insertDelivery(webhookDeliveryFromRow(command.values))))
          continue
        }
        const where = Object.fromEntries((command.condition as { filters: Array<{ field: string; value: unknown }> }).filters.map((filter) => [filter.field, filter.value]))
        const tenantId = where.tenantId as string
        const current = endpoints ? await store.getEndpoint(tenantId, String(command.id)) : await store.getDelivery(tenantId, String(command.id))
        if (current === null || Object.entries(where).some(([field, value]) => (current as unknown as Record<string, unknown>)[field] !== value)) throw new ConflictError("The batch condition matched no row. Fix: read the row again and retry.")
        if (command.kind === "delete") writes.push(() => store.deleteEndpoint(tenantId, String(command.id)))
        if (command.kind !== "update") continue
        if (endpoints) {
          const row = { ...webhookEndpointRow(current as WebhookEndpointRecord), consecutiveFailures: (current as WebhookEndpointRecord).consecutiveFailures, ...command.values }
          writes.push(async () => {
            await store.updateEndpoint(webhookEndpointFromRow(row), where.version as number)
            if (command.values.consecutiveFailures === 0) await store.recordEndpointOutcome(tenantId, current.id, true)
          })
        } else {
          const row = { ...webhookDeliveryRow(current as WebhookDeliveryRecord), ...command.values }
          writes.push(() => store.updateDelivery(webhookDeliveryFromRow(row), where as { attempts: number; generation: number }))
        }
      }
      const results = await record(commands.filter((command) => command.kind === "audit"))
      for (const write of writes) await write()
      return commands.map((command) => ({ kind: command.kind, result: command.kind === "audit" ? results[0]!.result : { affectedRows: command.kind === "check" ? 0 : 1 } }))
    },
  })
}

export function harness(options: HarnessOptions = {}) {
  let clock = Date.parse("2030-01-01T00:00:00.000Z")
  let counter = 0
  const audits: AuditRecord[] = []
  const sent: WebhookSendRequest[] = []
  const answers = [...(options.answers ?? [])]
  const queue = fakeQueue()
  const base = createInMemoryWebhookStore()
  const { bind: _bind, ...unbound } = base
  const store: WebhookStore = options.transactional === true ? base : unbound
  const persistence = (options.transactional === true ? transactionProvider() : applying(base)) as PersistenceProvider
  const environment = createOperationContext({
    persistence, runtimeCapabilities: { deferredExecution: false, cache: false }, clock: { now: () => new Date(clock) },
    idGenerator: () => `op-${++counter}`, auditSinkFactory: { create: () => ({ write: async (record: AuditRecord) => { audits.push(record) } }) },
  })
  const key = crypto.getRandomValues(new Uint8Array(32))
  const webhooks = createWebhooks({
    store, jobs: queue.store,
    encryption: createFieldEncryption({ keys: { currentKey: async () => ({ id: "k1", material: key }), keyById: async () => ({ id: "k1", material: key }) } as never }),
    transport: {
      async send(request) {
        sent.push(request)
        const answer = answers.shift() ?? 200
        if (answer instanceof Error) throw answer
        return typeof answer === "number" ? { status: answer } : answer
      },
    },
    events: [{ type: "order.created", project: (payload) => { const { id, hidden } = payload as { id: string; hidden?: boolean }; return hidden ? undefined : { id } } }],
    environment,
    system: ({ tenantId, operationKey, correlationId }) => requestFor(tenantId, operationKey, "webhooks-system", correlationId),
    authorize: ({ action, operation }) => {
      if (options.allow === false) return { allowed: false }
      if (/\.(get|list)$/.test(action)) return { allowed: true }
      const request = operation.request!
      return { allowed: true, plan: createUnrestrictedMutationPlan({ identity: request.identity, scope: request.scope, writableFields: new Set<string>() }) }
    },
    ...(options.policy === undefined ? {} : { policy: options.policy }),
    ...(options.urlPolicy === undefined ? {} : { urlPolicy: options.urlPolicy }),
    id: () => `u${(++counter).toString().padStart(6, "0")}`,
    random: () => 0,
  })
  const call = <T = any>(action: Parameters<typeof webhooks.run>[0], input: unknown, tenantId = "t1") => webhooks.run(action, input, { request: requestFor(tenantId, webhookOperationKey(action)) }) as Promise<T>
  const run = async (index: number) => {
    const args = queue.jobs[index]!
    queue.done.add(args.job.idempotencyKey!)
    return webhooks.jobDefinition.execute({ payload: webhooks.jobDefinition.decodePayload(args.job.payload), executionScope: args.job.executionScope } as unknown as JobExecution)
  }
  /** Runs every job not yet run, including those the runs enqueue. */
  const drain = async () => {
    for (let index = 0; index < queue.jobs.length; index++) if (!queue.done.has(queue.jobs[index]!.job.idempotencyKey!)) await run(index)
  }
  const envelope = (messageId: string, payload: Record<string, unknown> = { id: "o1", internalNote: "private" }, tenantId = "t1", eventType = "order.created"): EventEnvelope => {
    const request = requestFor(tenantId)
    return createEventEnvelope({ messageId, eventType, payloadVersion: 1, occurredAt: "2030-01-01T00:00:00.000Z", scope: request.scope, correlationId: "corr-1", producer: { service: "svc" }, provenance: durableProvenanceFromRequest(request), payload })
  }
  /** Audit records: written by the sink in a transaction, or carried as a command of the atomic batch. */
  const recorded = (): AuditRecord[] => [...audits, ...((persistence as { received?: Array<Array<{ kind: string; record?: AuditRecord }>> }).received ?? []).flat().flatMap((command) => (command.kind === "audit" ? [command.record!] : []))]
  return { persistence, webhooks, store, queue, sent, recorded, call, run, drain, envelope, advance: (ms: number) => { clock += ms }, now: () => new Date(clock) }
}
