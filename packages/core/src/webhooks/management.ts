import type { TraceContext } from "../telemetry/tracing"
/**
 * Endpoint management as operations: each action is validated, authorized by the application, audited and scoped to the
 * tenant of the request. A secret appears only in the result of `endpoints.create` and `endpoints.rotate-secret`.
 */
import { AUDIT_ERASED_TEXT } from "../events/durability/auditChain"
import { LegalHoldError } from "../governance/holds"
import { ConfigurationError, ConflictError, ForbiddenError, NotFoundError, ValidationError } from "../domain/errors"
import type { RequestContext } from "../domain/requestContext"
import { createOperation } from "../operation/createOperation"
import { runComposedOperation } from "../operation/operationPipeline"
import type { AtomicBatchCommand } from "../persistence/atomicBatchCommands"
import type { ExecutionDeadline } from "../operation/deadline"
import type { AuthorizationDecision, OperationDefinition } from "../operation/operationDefinition"
import type { AuthorizationOperationContext } from "../operation/operationContext"
import type { OperationEnvironment } from "../operation/operationRunContext"
import { checkWebhookUrl, type WebhookUrlPolicy } from "./address"
import { enqueueWebhookAttempt, newWebhookDelivery, sealWebhookSecret, WEBHOOK_TEST_EVENT_TYPE, type WebhookRuntime } from "./delivery"
import { deleteWebhookEndpointCommand, insertWebhookDeliveryCommand, insertWebhookEndpointCommand, updateWebhookDeliveryCommand, updateWebhookEndpointCommand, checkWebhookEndpointCommand } from "./records"
import { generateWebhookSecret } from "./signature"
import type { WebhookDeliveryRecord, WebhookDeliveryStatus, WebhookEndpointRecord, WebhookStore } from "./types"

export const WEBHOOK_ACTIONS = [
  "endpoints.create", "endpoints.update", "endpoints.pause", "endpoints.resume", "endpoints.rotate-secret", "endpoints.delete",
  "endpoints.get", "endpoints.list", "endpoints.test", "deliveries.list", "deliveries.get", "deliveries.replay", "deliveries.replay-range",
] as const
export type WebhookAction = (typeof WEBHOOK_ACTIONS)[number]
const READ_ACTIONS: ReadonlySet<WebhookAction> = new Set(["endpoints.get", "endpoints.list", "deliveries.list", "deliveries.get"])

export const webhookOperationKey = (action: WebhookAction): string => `xonava.webhooks.${action}`

export type WebhookAuthorizer = (args: { readonly action: WebhookAction; readonly input: Readonly<Record<string, unknown>>; readonly operation: AuthorizationOperationContext }) => AuthorizationDecision | Promise<AuthorizationDecision>

export interface WebhookEndpointView {
  readonly id: string
  readonly url: string
  readonly description: string
  readonly eventTypes: readonly string[]
  readonly status: WebhookEndpointRecord["status"]
  readonly statusReason?: string
  readonly consecutiveFailures: number
  /** How many secrets sign right now: 2 or more during a rotation. */
  readonly signingSecrets: number
  readonly createdAt: string
  readonly updatedAt: string
}

export type WebhookDeliveryView = Omit<WebhookDeliveryRecord, "tenantId" | "body"> & { readonly body?: string }

const DEFAULT_PAGE = 50
const MAX_PAGE = 100
const DEFAULT_ROTATION_OVERLAP_SECONDS = 24 * 3600
const MAX_ROTATION_OVERLAP_SECONDS = 7 * 24 * 3600
const MAX_LIVE_SECRETS = 4

export function webhookEndpointView(record: WebhookEndpointRecord, now: Date): WebhookEndpointView {
  const { secrets, tenantId: _tenant, version: _version, ...rest } = record
  return { ...rest, signingSecrets: secrets.filter((secret) => secret.expiresAt === undefined || secret.expiresAt > now.toISOString()).length }
}

function deliveryView(record: WebhookDeliveryRecord, withBody: boolean): WebhookDeliveryView {
  const { tenantId: _tenant, body, ...rest } = record
  return withBody ? { ...rest, body } : rest
}

type Input = Readonly<Record<string, unknown>>

const invalid = (message: string): never => { throw new ValidationError(message) }

function only(input: unknown, keys: readonly string[]): Input {
  if (typeof input !== "object" || input === null || Array.isArray(input)) return invalid("The input must be an object")
  const unknown = Object.keys(input).filter((key) => !keys.includes(key))
  return unknown.length === 0 ? (input as Input) : invalid(`Unknown field: ${unknown.join(", ").slice(0, 100)}`)
}

const text = (input: Input, key: string, max = 200): string => {
  const value = input[key]
  return typeof value === "string" && value.length > 0 && value.length <= max ? value : invalid(`${key} must be a string of 1 to ${max} characters`)
}

const whole = (input: Input, key: string, fallback: number, min: number, max: number): number => {
  const value = input[key] ?? fallback
  return typeof value === "number" && Number.isSafeInteger(value) && value >= min && value <= max ? value : invalid(`${key} must be a whole number from ${min} to ${max}`)
}

const instant = (input: Input, key: string): string => {
  const value = text(input, key, 40)
  const time = Date.parse(value)
  return Number.isNaN(time) ? invalid(`${key} must be a date`) : new Date(time).toISOString()
}

const statusFilter = (value: unknown): WebhookDeliveryStatus | undefined =>
  value === undefined || value === "pending" || value === "succeeded" || value === "failed" || value === "skipped" ? value : invalid("status must be pending, succeeded, failed or skipped")

export interface WebhookManagementOptions {
  readonly runtime: WebhookRuntime
  /** The application's operation environment, without a request. */
  readonly environment: OperationEnvironment
  readonly authorize: WebhookAuthorizer
  readonly urlPolicy: WebhookUrlPolicy
}

/** The writes of one action: applied by the store inside the transaction, or collected as commands of one batch. */
interface Writes {
  insertEndpoint(record: WebhookEndpointRecord): Promise<void>
  /** Refused with a conflict when the stored version moved. */
  updateEndpoint(record: WebhookEndpointRecord, expectedVersion: number, resetFailures?: boolean): Promise<void>
  deleteEndpoint(record: WebhookEndpointRecord): Promise<void>
  insertDelivery(record: WebhookDeliveryRecord): Promise<WebhookDeliveryRecord>
  updateDelivery(record: WebhookDeliveryRecord, expected: { readonly attempts: number; readonly generation: number }): Promise<void>
  /** Keeps the batch from committing if the endpoint changed after it was read. */
  unchanged(record: WebhookEndpointRecord): void
}

interface Run {
  readonly store: WebhookStore
  readonly writes: Writes
  readonly tenantId: string
  /** Deliveries to enqueue once the operation has committed. */
  readonly enqueue: WebhookDeliveryRecord[]
  /** The most rows one `replay-range` may write. */
  readonly maxRange: number
}

const endpointConflict = (): never => { throw new ConflictError("The webhook endpoint changed while it was being updated. Fix: read it again and retry.") }
const deliveryConflict = (): never => { throw new ConflictError("The delivery changed while it was being replayed. Fix: read it again and retry.") }

function storeWrites(store: WebhookStore, tenantId: string): Writes {
  return {
    insertEndpoint: (record) => store.insertEndpoint(record),
    async updateEndpoint(record, expectedVersion, resetFailures) {
      if (!(await store.updateEndpoint(record, expectedVersion))) endpointConflict()
      if (resetFailures === true) await store.recordEndpointOutcome(tenantId, record.id, true)
    },
    async deleteEndpoint(record) {
      if (!(await store.deleteEndpoint(tenantId, record.id))) endpointConflict()
    },
    insertDelivery: async (record) => (await store.insertDelivery(record)).delivery,
    async updateDelivery(record, expected) {
      if (!(await store.updateDelivery(record, expected))) deliveryConflict()
    },
    unchanged: () => {},
  }
}

function batchWrites(store: WebhookStore, commands: AtomicBatchCommand[]): Writes {
  return {
    insertEndpoint: async (record) => { commands.push(insertWebhookEndpointCommand(record)) },
    updateEndpoint: async (record, expectedVersion, resetFailures) => { commands.push(updateWebhookEndpointCommand(record, expectedVersion, resetFailures)) },
    deleteEndpoint: async (record) => {
      // A batch refused by its own guard reads as a conflict, so the hold is named before it is built.
      await store.assertDeletable(record.tenantId)
      commands.push(deleteWebhookEndpointCommand(record))
    },
    insertDelivery: async (record) => { commands.push(insertWebhookDeliveryCommand(record)); return record },
    updateDelivery: async (record, expected) => { commands.push(updateWebhookDeliveryCommand(record, expected)) },
    unchanged: (record) => { commands.push(checkWebhookEndpointCommand(record)) },
  }
}

export interface WebhookManagement {
  run(action: WebhookAction, input: unknown, options: { readonly request: RequestContext; readonly signal?: AbortSignal; readonly deadline?: ExecutionDeadline; /** The trace a delivery this action queues (replay, test) continues. */ readonly traceContext?: TraceContext }): Promise<unknown>
}

export function createWebhookManagement(options: WebhookManagementOptions): WebhookManagement {
  const { runtime, urlPolicy } = options
  if (typeof options.authorize !== "function") throw new ConfigurationError("Webhooks need an authorizer: management never decides authority itself.")
  if ((options.environment as { request?: unknown }).request !== undefined) throw new ConfigurationError("The webhook environment must not carry a request: each call passes its own.")
  const now = (): Date => runtime.now()

  const endpointUrl = (input: Input): string => {
    const checked = checkWebhookUrl(input.url, urlPolicy)
    return "refused" in checked ? invalid(`The endpoint URL is refused: ${checked.refused}`) : checked.url.href
  }
  const eventTypes = (input: Input): string[] => {
    const value = input.eventTypes
    if (!Array.isArray(value) || value.length === 0 || value.length > 100) return invalid("eventTypes must list 1 to 100 event types")
    const unknown = value.filter((type) => typeof type !== "string" || !runtime.events.has(type))
    return unknown.length === 0 ? [...new Set(value as string[])] : invalid(`Unknown event type: ${String(unknown[0]).slice(0, 100)}. Fix: subscribe to a declared event type.`)
  }
  const description = (input: Input): string =>
    input.description === undefined ? "" : typeof input.description === "string" && input.description.length <= 500 ? input.description : invalid("description must be a string of at most 500 characters")

  const endpoint = async (run: Run, id: string): Promise<WebhookEndpointRecord> =>
    (await run.store.getEndpoint(run.tenantId, id)) ?? (() => { throw new NotFoundError("Webhook endpoint not found") })()

  const change = async (run: Run, current: WebhookEndpointRecord, patch: Partial<WebhookEndpointRecord>): Promise<WebhookEndpointRecord> => {
    const next = { ...current, ...patch, version: current.version + 1, updatedAt: now().toISOString() }
    await run.writes.updateEndpoint(next, current.version)
    return next
  }

  const delivery = async (run: Run, id: string): Promise<WebhookDeliveryRecord> =>
    (await run.store.getDelivery(run.tenantId, id)) ?? (() => { throw new NotFoundError("Webhook delivery not found") })()

  const activeFor = async (run: Run, id: string): Promise<WebhookEndpointRecord> => {
    const found = await endpoint(run, id)
    if (found.status !== "active") throw new ConflictError(`The endpoint is ${found.status}. Fix: resume it first.`)
    return found
  }

  /** A new generation: the same webhook-id, a new round of attempts. An older job of the delivery then does nothing. */
  const replay = async (run: Run, record: WebhookDeliveryRecord): Promise<WebhookDeliveryRecord> => {
    if (record.body === AUDIT_ERASED_TEXT) throw new ValidationError("Replay refused: this delivery's body was erased, so there is nothing to send. Fix: leave it out of the replay.")
    const next: WebhookDeliveryRecord = { ...record, status: "pending", attempts: 0, generation: record.generation + 1, updatedAt: now().toISOString() }
    await run.writes.updateDelivery(next, { attempts: record.attempts, generation: record.generation })
    run.enqueue.push(next)
    return next
  }

  const actions: { readonly [K in WebhookAction]: (input: unknown, run: Run) => Promise<unknown> } = {
    async "endpoints.create"(raw, run) {
      const input = only(raw, ["url", "eventTypes", "description"])
      const fields = { url: endpointUrl(input), eventTypes: eventTypes(input), description: description(input) }
      if ((await run.store.listEndpoints(run.tenantId, { limit: runtime.policy.maxEndpointsPerTenant })).length >= runtime.policy.maxEndpointsPerTenant) throw new ConflictError(`A tenant may have at most ${runtime.policy.maxEndpointsPerTenant} webhook endpoints.`)
      const id = `whe_${runtime.id().replace(/[^a-zA-Z0-9]/g, "").slice(0, 40)}`
      const secret = generateWebhookSecret()
      const at = now().toISOString()
      const record: WebhookEndpointRecord = { id, tenantId: run.tenantId, ...fields, status: "active", secrets: [{ sealed: await sealWebhookSecret(runtime, run.tenantId, id, secret), createdAt: at }], consecutiveFailures: 0, version: 1, createdAt: at, updatedAt: at }
      await run.writes.insertEndpoint(record)
      return { endpoint: webhookEndpointView(record, now()), secret }
    },
    async "endpoints.update"(raw, run) {
      const input = only(raw, ["id", "url", "eventTypes", "description"])
      const current = await endpoint(run, text(input, "id"))
      const patch = {
        ...(input.url === undefined ? {} : { url: endpointUrl(input) }),
        ...(input.eventTypes === undefined ? {} : { eventTypes: eventTypes(input) }),
        ...(input.description === undefined ? {} : { description: description(input) }),
      }
      return webhookEndpointView(await change(run, current, patch), now())
    },
    async "endpoints.pause"(raw, run) {
      const current = await endpoint(run, text(only(raw, ["id"]), "id"))
      return webhookEndpointView(await change(run, current, { status: "paused", statusReason: "paused by a user" }), now())
    },
    async "endpoints.resume"(raw, run) {
      const current = await endpoint(run, text(only(raw, ["id"]), "id"))
      const { statusReason: _reason, ...rest } = current
      const next = { ...rest, status: "active" as const, consecutiveFailures: 0, version: current.version + 1, updatedAt: now().toISOString() }
      await run.writes.updateEndpoint(next, current.version, true)
      return webhookEndpointView({ ...next, consecutiveFailures: 0 }, now())
    },
    async "endpoints.rotate-secret"(raw, run) {
      const input = only(raw, ["id", "overlapSeconds"])
      const overlap = whole(input, "overlapSeconds", DEFAULT_ROTATION_OVERLAP_SECONDS, 0, MAX_ROTATION_OVERLAP_SECONDS)
      const current = await endpoint(run, text(input, "id"))
      const at = now()
      const until = new Date(at.getTime() + overlap * 1000).toISOString()
      const secret = generateWebhookSecret()
      const kept = current.secrets
        .map((entry) => (entry.expiresAt === undefined || entry.expiresAt > until ? { ...entry, expiresAt: until } : entry))
        .filter((entry) => entry.expiresAt! > at.toISOString())
        .slice(-(MAX_LIVE_SECRETS - 1))
      const next = await change(run, current, { secrets: [...kept, { sealed: await sealWebhookSecret(runtime, run.tenantId, current.id, secret), createdAt: at.toISOString() }] })
      return { endpoint: webhookEndpointView(next, now()), secret }
    },
    async "endpoints.delete"(raw, run) {
      const id = text(only(raw, ["id"]), "id")
      await run.writes.deleteEndpoint(await endpoint(run, id))
      return { id, deleted: true }
    },
    async "endpoints.get"(raw, run) {
      return webhookEndpointView(await endpoint(run, text(only(raw, ["id"]), "id")), now())
    },
    async "endpoints.list"(raw, run) {
      const input = only(raw, ["after", "limit"])
      const limit = whole(input, "limit", DEFAULT_PAGE, 1, MAX_PAGE)
      const rows = await run.store.listEndpoints(run.tenantId, { limit, ...(input.after === undefined ? {} : { after: text(input, "after") }) })
      return { rows: rows.map((row) => webhookEndpointView(row, now())), nextCursor: rows.length === limit ? rows.at(-1)!.id : null }
    },
    async "endpoints.test"(raw, run) {
      const target = await activeFor(run, text(only(raw, ["id"]), "id"))
      const eventId = `test:${runtime.id()}`
      const body = JSON.stringify({ type: WEBHOOK_TEST_EVENT_TYPE, timestamp: now().toISOString(), data: {} })
      run.writes.unchanged(target)
      const stored = await run.writes.insertDelivery(newWebhookDelivery(runtime, target, { eventId, eventType: WEBHOOK_TEST_EVENT_TYPE, body }))
      run.enqueue.push(stored)
      return deliveryView(stored, true)
    },
    async "deliveries.list"(raw, run) {
      const input = only(raw, ["endpointId", "status", "from", "to", "after", "limit"])
      const limit = whole(input, "limit", DEFAULT_PAGE, 1, MAX_PAGE)
      const status = statusFilter(input.status)
      const target = await endpoint(run, text(input, "endpointId"))
      const rows = await run.store.listDeliveries(run.tenantId, {
        endpointId: target.id, limit, ...(status === undefined ? {} : { status }),
        ...(input.from === undefined ? {} : { from: instant(input, "from") }), ...(input.to === undefined ? {} : { to: instant(input, "to") }),
        ...(input.after === undefined ? {} : { after: text(input, "after") }),
      })
      return { rows: rows.map((row) => deliveryView(row, false)), nextCursor: rows.length === limit ? rows.at(-1)!.id : null }
    },
    async "deliveries.get"(raw, run) {
      return deliveryView(await delivery(run, text(only(raw, ["id"]), "id")), true)
    },
    async "deliveries.replay"(raw, run) {
      const record = await delivery(run, text(only(raw, ["id"]), "id"))
      run.writes.unchanged(await activeFor(run, record.endpointId))
      return deliveryView(await replay(run, record), false)
    },
    async "deliveries.replay-range"(raw, run) {
      const input = only(raw, ["endpointId", "from", "to", "status", "after", "limit"])
      const limit = Math.min(whole(input, "limit", DEFAULT_PAGE, 1, MAX_PAGE), run.maxRange)
      const status = statusFilter(input.status)
      const target = await activeFor(run, text(input, "endpointId"))
      run.writes.unchanged(target)
      const rows = await run.store.listDeliveries(run.tenantId, {
        endpointId: target.id, limit, from: instant(input, "from"), to: instant(input, "to"),
        ...(status === undefined ? {} : { status }), ...(input.after === undefined ? {} : { after: text(input, "after") }),
      })
      const kept = rows.filter((row) => row.body !== AUDIT_ERASED_TEXT)
      for (const row of kept) await replay(run, row)
      return { replayed: kept.length, nextCursor: rows.length === limit ? rows.at(-1)!.id : null }
    },
  }

  const persistence = (options.environment as { readonly persistence?: { readonly capabilities?: { readonly maxBatchItems?: number } } }).persistence
  // One batch also holds the endpoint check and the audit record.
  const maxRange = runtime.store.bind === undefined ? (persistence?.capabilities?.maxBatchItems ?? MAX_PAGE) - 2 : MAX_PAGE

  function definition(action: WebhookAction, enqueue: WebhookDeliveryRecord[], tenantId: string): OperationDefinition<Input, unknown> {
    const key = webhookOperationKey(action)
    const authorize = async ({ operation, input }: { operation: AuthorizationOperationContext; input: Input }) => options.authorize({ action, input, operation })
    const authorization = { authorize }
    const audit = {
      action: `webhooks.${action}`,
      resourceType: action.startsWith("endpoints.") ? "webhook-endpoint" : "webhook-delivery",
      resolveResourceId: ({ input, result }: { input: Input; result: unknown }) => String(input.id ?? input.endpointId ?? (result as { endpoint?: { id?: string } } | undefined)?.endpoint?.id ?? action),
      extractOldValue: ({ input }: { input: Input }) => ({ ...input }),
      // The secret of a create or a rotation is dropped before anything is recorded.
      extractNewValue: ({ result }: { result: unknown }) => {
        const { secret: _secret, rows: _rows, body: _body, ...rest } = result as Record<string, unknown>
        return rest
      },
    }
    const run = (store: WebhookStore, writes: Writes): Run => ({ store, writes, tenantId, enqueue, maxRange })
    if (READ_ACTIONS.has(action)) {
      return { key, kind: "read", exposure: "protected", authorization, audit: { ...audit, required: false, auditGuarantee: "best-effort" }, execute: ({ input }) => actions[action](input, run(runtime.store, storeWrites(runtime.store, tenantId))) }
    }
    const mutation = { key, kind: "mutation" as const, idempotency: { mode: "forbidden" as const }, audit: { ...audit, auditGuarantee: "atomic" as const } }
    if (runtime.store.bind !== undefined) {
      return {
        ...mutation, authorization, atomicity: { kind: "standard", mode: "required" },
        // Inside a transaction the store joins it, so the change and its audit record commit together.
        execute: ({ operation, input }: { operation: { persistence: unknown }; input: Input }) => {
          const store = runtime.store.bind!(operation.persistence as never)
          return actions[action](input, run(store, storeWrites(store, tenantId)))
        },
      }
    }
    return {
      ...mutation,
      atomicity: { kind: "atomic-batch" },
      commands: "semantic",
      // The commands are built here and each names the tenant; an authorization plan's row constraints are not applied to them.
      authorization: { authorize: async (args: { operation: AuthorizationOperationContext; input: Input }) => ((await authorize(args)).allowed ? { allowed: true } : { allowed: false }) },
      prepare: async ({ input }: { input: Input }) => {
        const commands: AtomicBatchCommand[] = []
        const result = await actions[action](input, run(runtime.store, batchWrites(runtime.store, commands)))
        return { commands, result }
      },
    } as unknown as OperationDefinition<Input, unknown>
  }

  return {
    async run(action, input, call) {
      if (!WEBHOOK_ACTIONS.includes(action)) throw new ValidationError("Unknown webhook action")
      const scope = call.request.scope
      if (scope.kind !== "tenant") throw new ForbiddenError("Webhooks are managed inside a tenant")
      const enqueue: WebhookDeliveryRecord[] = []
      const operation = { ...options.environment, request: call.request, signal: call.signal ?? call.request.signal, ...(call.deadline === undefined ? {} : { deadline: call.deadline }) }
      const batched = runtime.store.bind === undefined && !READ_ACTIONS.has(action)
      const result = batched
        ? await runComposedOperation({ operation: { ...operation, requireMutationPlan: false }, definition: definition(action, enqueue, scope.tenantId), input: (input ?? {}) as Input })
        : await createOperation(definition(action, enqueue, scope.tenantId)).run({ operation, input: (input ?? {}) as Input })
      // A batch cannot delete by condition. Rows left by a crash here are never sent: their endpoint is gone.
      // A hold placed after the commit keeps them, which is what it is for: the endpoint is gone either way.
      if (batched && action === "endpoints.delete") await runtime.store.deleteDeliveries(scope.tenantId, (result as { id: string }).id).catch((error: unknown) => { if (!(error instanceof LegalHoldError)) throw error })
      // After the commit, so a worker never reads a row that is not there yet. A replay repairs a lost enqueue.
      for (const record of enqueue) await enqueueWebhookAttempt(runtime, record, undefined, call.traceContext)
      return result
    },
  }
}
