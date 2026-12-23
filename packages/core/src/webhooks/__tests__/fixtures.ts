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
import type { WebhookSendRequest, WebhookStore } from "../types"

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
}

export function harness(options: HarnessOptions = {}) {
  let clock = Date.parse("2030-01-01T00:00:00.000Z")
  let counter = 0
  const audits: AuditRecord[] = []
  const sent: WebhookSendRequest[] = []
  const answers = [...(options.answers ?? [])]
  const queue = fakeQueue()
  const base = createInMemoryWebhookStore()
  const store: WebhookStore = options.transactional === true ? { ...base, bind: () => store } : base
  const persistence = (options.transactional === true ? transactionProvider() : createSemanticTestProvider()) as PersistenceProvider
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
  return { webhooks, store, queue, sent, recorded, call, run, drain, envelope, advance: (ms: number) => { clock += ms }, now: () => new Date(clock) }
}
