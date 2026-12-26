# Use one domain with a database

Some domains must remember things: a job to run, a number already given out, who changed what. They need a database, and nothing else from the framework: no entity, no route, no `CRUD()`. Each example on this page is a complete program for plain Node.

New here? Read [Use one domain on its own](use-one-domain.md) first. It has the domains that need no database.

```sh
npm install @xonava/core @xonava/adapters drizzle-orm @libsql/client zod
```

## Before you start

The examples use an SQLite database in memory, so you can run them without a server. Save this file next to them as `database.ts`:

```ts
// database.ts
import { createClient } from "@libsql/client"
import { drizzle } from "drizzle-orm/d1"
import { createDrizzleSession } from "@xonava/adapters/drizzle-d1"
import { createLibsqlDatabase } from "@xonava/adapters/libsql"
import { createD1SchemaMigrator } from "@xonava/adapters/migrate"

export const database = createLibsqlDatabase(createClient({ url: ":memory:" }))
export const db = drizzle(database)
export const session = createDrizzleSession(db)

// Creates the tables of the framework.
await createD1SchemaMigrator({ database }).apply()
```

For PostgreSQL or MySQL take the store of the same name from `@xonava/adapters/drizzle-pg` or `@xonava/adapters/drizzle-mysql`. See [persistence setup](persistence-setup.md).

Many examples need two plain values:

- A **scope** says whose data it is, for example `{ kind: "tenant", tenantId: "t1" }`.
- A **principal** is the person or program that acts. Your own login code has already checked who it is.

| Domain | Import from `@xonava/core/` | What you give it |
| --- | --- | --- |
| [Audit](#audit) | `events` | A record of what happened |
| [Idempotency](#idempotency) | `events` | A key and a fingerprint of the request |
| [Outbox](#outbox) | `events` | An event and a function that sends it |
| [Jobs](#jobs) | `execution` | A job type and its data |
| [Schedules](#schedules) | `execution` | A job type and a time pattern |
| [Workflow](#workflow) | `workflow` | A list of steps |
| [Number sequences](#number-sequences) | `sequence` | A name and a scope |
| [History of a row](#history-of-a-row) | `temporal` | Each state of the row |
| [Files](#files) | `storage`, `object-store` | A file store and the file |
| [Notifications](#notifications) | `notifications` | The types and the recipients |
| [Webhooks](#webhooks) | `webhooks` | The addresses and the events |
| [Service accounts and API keys](#service-accounts-and-api-keys) | `machine-identity` | What a key may do |
| [Approvals](#approvals) | `approval` | The change that needs a second person |

## Audit

Keeps who did what, and when.

```ts
import { buildAuditRecord } from "@xonava/core/events"
import type { Principal } from "@xonava/core/domain"
import { DrizzleAuditSink } from "@xonava/adapters/drizzle-d1"
import { xonavaAuditRecords } from "@xonava/adapters/drizzle-d1/schema"
import { database, session } from "./database.js"

const audit = new DrizzleAuditSink(session, xonavaAuditRecords)
const ada: Principal = { id: "ada", kind: "human", authentication: { kind: "authenticated", method: "password", authenticatedAt: new Date().toISOString() } }

await audit.write(buildAuditRecord({
  id: "audit-1", occurredAt: new Date(), actor: ada, tenantId: "t1",
  action: "price.change", resourceType: "product", resourceId: "p1", oldValue: { price: 9 }, newValue: { price: 12 },
}))

const { results } = await database.prepare("SELECT actor_id, action FROM audit_records").all()
console.log(JSON.stringify(results)) // [{"actor_id":"ada","action":"price.change"}]
```

## Idempotency

Makes sure that a request sent twice does its work once. The second call gets the first answer.

```ts
import { idempotencyCommitCommand, insertCommand, supportsSemanticAtomicBatch, type EntityDescriptor } from "@xonava/core/persistence"
import { createDrizzlePersistenceProvider, DrizzleD1IdempotencyStore, DrizzleEntityRegistry } from "@xonava/adapters/drizzle-d1"
import { xonavaIdempotencyAssertions, xonavaIdempotencyReceipts } from "@xonava/adapters/drizzle-d1/schema"
import { integer, sqliteTable, text } from "drizzle-orm/sqlite-core"
import { database, db, session } from "./database.js"

// Your own table.
await database.prepare("CREATE TABLE payments (id TEXT PRIMARY KEY, amount INTEGER NOT NULL)").run()
const payments = sqliteTable("payments", { id: text("id").primaryKey(), amount: integer("amount").notNull() })
const PAYMENT: EntityDescriptor<{ id: string; amount: number }> = { name: "payment", primaryKey: "id", fields: { id: { type: "string" }, amount: { type: "integer" } } }

const store = new DrizzleD1IdempotencyStore<{ paymentId: string }>(session, xonavaIdempotencyReceipts)
const provider = createDrizzlePersistenceProvider({
  db, registry: new DrizzleEntityRegistry().register(PAYMENT, payments, { id: payments.id, amount: payments.amount }),
  idempotencyTable: xonavaIdempotencyReceipts, idempotencyAssertionTable: xonavaIdempotencyAssertions, mutationAssertionTable: xonavaIdempotencyAssertions,
})
if (!supportsSemanticAtomicBatch(provider)) throw new Error("Set mutationAssertionTable")

const pay = async (key: string, amount: number): Promise<string> => {
  const request = { scope: "payments:t1", key, fingerprint: String(amount) }
  const found = await store.acquire(request)
  if (found.outcome === "replay") return `again ${found.result.paymentId}`
  if (found.outcome !== "acquired") return found.outcome
  const commit = { ...request, token: found.token }
  const paymentId = `pay-${amount}`
  // The payment and the note that this key is used are written together, or not at all.
  await provider.executeSemanticAtomicBatch([insertCommand({ entity: PAYMENT, values: { id: paymentId, amount } }), idempotencyCommitCommand(commit)])
  await store.complete({ ...commit, result: { paymentId } })
  return paymentId
}

console.log(await pay("k1", 50)) // pay-50
console.log(await pay("k1", 50)) // again pay-50
console.log(await pay("k1", 99)) // conflict
```

## Outbox

Stores an event first and sends it afterwards. If sending fails, the event is still there and is sent again.

```ts
import { createCallerContext, encodeExecutionScopeId, type Principal } from "@xonava/core/domain"
import { createEventEnvelope, deliverOutboxMessage, type OutboxDeliveryKey, type OutboxDeliveryRecord } from "@xonava/core/events"
import { durableProvenanceFromRequest } from "@xonava/core/security"
import { createDrizzleD1OutboxStore, D1AtomicRecordBackend } from "@xonava/adapters/drizzle-d1"
import { database } from "./database.js"

const store = createDrizzleD1OutboxStore(new D1AtomicRecordBackend<OutboxDeliveryKey, OutboxDeliveryRecord>({
  database, table: "framework_outbox_delivery_records", encodeKey: ({ scopeId, messageId }) => `${scopeId}:${messageId}`,
}))

const scope = { kind: "tenant", tenantId: "t1" } as const
const ada: Principal = { id: "ada", kind: "human", authentication: { kind: "authenticated", method: "password", authenticatedAt: new Date().toISOString() } }
const caller = createCallerContext({ scope, principal: ada })
const envelope = createEventEnvelope({
  messageId: "m1", eventType: "order.created", payloadVersion: 1, occurredAt: new Date().toISOString(), scope,
  correlationId: caller.correlationId, producer: { service: "shop" }, provenance: durableProvenanceFromRequest(caller), payload: { orderId: "o1" },
})
const key = { messageId: "m1", scopeId: encodeExecutionScopeId(scope) }
await store.append({ envelope, scopeId: key.scopeId, idempotencyKey: "o1", state: "pending", attempt: 0, claim: null })

const publisher = { publish: async (event: typeof envelope) => { console.log(event.eventType, event.payload.orderId) } } // order.created o1
const sent = await deliverOutboxMessage({ store, key, publisher, owner: "worker-1", leaseMs: 30_000 })
console.log(sent.outcome) // published
```

## Jobs

Work that runs later, in the background. A failed job is tried again.

```ts
import { getTableColumns } from "drizzle-orm"
import { createCallerContext, type Principal } from "@xonava/core/domain"
import { createJobRegistry, dispatchDueJobs } from "@xonava/core/execution"
import { createDurableExecutionAuthority } from "@xonava/core/security"
import { createDrizzleJobStore } from "@xonava/adapters/drizzle-d1"
import { xonavaJobExecutions, xonavaJobs } from "@xonava/adapters/drizzle-d1/schema"
import { session } from "./database.js"

const store = createDrizzleJobStore(session, {
  jobsTable: xonavaJobs, executionsTable: xonavaJobExecutions,
  columnMap: { jobs: getTableColumns(xonavaJobs), executions: getTableColumns(xonavaJobExecutions) },
})
const registry = createJobRegistry()
registry.register({
  type: "mail.send", version: 1, scope: "tenant", maxAttempts: 3, retryDelayMs: 1_000, retryBackoffMultiplier: 2,
  decodePayload: (input) => input as Record<string, unknown>,
  execute: async ({ payload }) => {
    console.log("mail to", payload.to) // mail to ada@example.com
    return { success: true }
  },
})

const scope = { kind: "tenant", tenantId: "t1" } as const
const ada: Principal = { id: "ada", kind: "human", authentication: { kind: "authenticated", method: "password", authenticatedAt: new Date().toISOString() } }
// The job runs for this person. A job without it is stored and never runs.
const authority = createDurableExecutionAuthority({
  from: { request: createCallerContext({ scope, principal: ada }) }, definitionVersion: 1,
  causation: { kind: "operation", operationId: "signup" }, basis: { kind: "grant" },
})
await store.enqueue({ requester: { scope: "tenant", tenantId: "t1", actorId: "ada" }, authority, job: { executionScope: scope, jobType: "mail.send", jobVersion: 1, payload: { to: "ada@example.com" } } })

// Call this again and again in your worker.
const done = await dispatchDueJobs({ store, registry, workerId: "worker-1", leaseDurationMs: 30_000, claimLimit: 10, requester: { scope: "tenant", tenantId: "t1", actorId: "worker-1" } })
console.log(done.succeeded) // 1
```

## Schedules

Puts a job in the queue at fixed times. The pattern is a **cron expression**: minute, hour, day, month, weekday.

```ts
import { getTableColumns } from "drizzle-orm"
import { createCallerContext, type Principal } from "@xonava/core/domain"
import { materializeDueSchedules } from "@xonava/core/execution"
import { createDurableExecutionAuthority } from "@xonava/core/security"
import { createDrizzleJobStore, createDrizzleScheduleStore } from "@xonava/adapters/drizzle-d1"
import { xonavaJobExecutions, xonavaJobs, xonavaSchedules } from "@xonava/adapters/drizzle-d1/schema"
import { database, session } from "./database.js"

const jobStore = createDrizzleJobStore(session, {
  jobsTable: xonavaJobs, executionsTable: xonavaJobExecutions,
  columnMap: { jobs: getTableColumns(xonavaJobs), executions: getTableColumns(xonavaJobExecutions) },
})
const scheduleStore = createDrizzleScheduleStore(session, { schedulesTable: xonavaSchedules, columnMap: { schedules: getTableColumns(xonavaSchedules) } })

const scope = { kind: "tenant", tenantId: "t1" } as const
const ada: Principal = { id: "ada", kind: "human", authentication: { kind: "authenticated", method: "password", authenticatedAt: new Date().toISOString() } }
const authority = createDurableExecutionAuthority({
  from: { request: createCallerContext({ scope, principal: ada }) }, definitionVersion: 1,
  causation: { kind: "operation", operationId: "setup" }, basis: { kind: "grant" },
})
const { schedule } = await scheduleStore.createSchedule({
  requester: { scope: "tenant", tenantId: "t1", actorId: "ada" }, authority,
  schedule: { id: "t1-report", executionScope: scope, jobType: "report.build", jobVersion: 1, payload: {}, cronExpression: "0 3 * * *", timezone: "UTC" },
  now: new Date("2026-01-01T00:00:00Z"),
})
console.log(schedule.nextRunAt?.toISOString()) // 2026-01-01T03:00:00.000Z

// Call this again and again in your worker, next to the one that runs the jobs.
const result = await materializeDueSchedules({ scheduleStore, jobStore, workerId: "worker-1" })
const queued = await database.prepare("SELECT count(*) AS n FROM jobs").first<{ n: number }>()
console.log(result.jobsEnqueued, queued?.n) // 1 1
```

## Workflow

Several steps that belong together. Each finished step is stored, so after a crash the workflow goes on where it stopped.

```ts
import { createCallerContext, type Principal } from "@xonava/core/domain"
import { createDurableExecutionAuthority } from "@xonava/core/security"
import { createWorkflowRegistry, defineWorkflow, dispatchWorkflows } from "@xonava/core/workflow"
import { DrizzleD1WorkflowStore } from "@xonava/adapters/drizzle-d1"
import { database } from "./database.js"

const store = new DrizzleD1WorkflowStore(database)
const registry = createWorkflowRegistry()
registry.register(defineWorkflow({
  type: "order", version: 1, initialStep: "pay",
  decodeVariables: (stored) => stored as Record<string, unknown>,
  steps: {
    pay: { name: "pay", datasource: "main", execute: async () => ({ kind: "next", step: "ship", variables: { paid: true } }) },
    ship: { name: "ship", datasource: "main", execute: async ({ variables }) => ({ kind: "complete", variables: { ...variables, shipped: true } }) },
  },
}))

const scope = { kind: "tenant", tenantId: "t1" } as const
const ada: Principal = { id: "ada", kind: "human", authentication: { kind: "authenticated", method: "password", authenticatedAt: new Date().toISOString() } }
const authority = createDurableExecutionAuthority({
  from: { request: createCallerContext({ scope, principal: ada }) }, definitionVersion: 1,
  causation: { kind: "operation", operationId: "checkout" }, basis: { kind: "grant" },
})
await store.start({ id: "order-1", workflowType: "order", workflowVersion: 1, executionScope: scope, initialStep: "pay", variables: {}, authority })

// Each call runs one step of every workflow that is due.
for (let step = 0; step < 2; step++) await dispatchWorkflows({ store, registry, workerId: "worker-1", claimLimit: 10, leaseDurationMs: 60_000 })
const order = await store.get("order-1")
console.log(order?.status, JSON.stringify(order?.variables)) // succeeded {"paid":true,"shipped":true}
```

More about events, jobs, schedules and workflows: see [events and workflows](events-and-workflows.md).

## Number sequences

Gives out numbers without a double, for example for invoices.

```ts
import { encodeExecutionScopeId } from "@xonava/core/domain"
import { allocateSequence } from "@xonava/core/sequence"
import { DrizzleD1SequenceStore } from "@xonava/adapters/drizzle-d1"
import { database } from "./database.js"

const store = new DrizzleD1SequenceStore(database)
const scopeId = encodeExecutionScopeId({ kind: "tenant", tenantId: "t1" })
const definition = { name: "invoice", prefix: "INV-", padding: 5, reset: "year", periodFormat: "compact" } as const
const next = async () => (await allocateSequence(store, { scopeId, definition, at: new Date("2026-03-01T00:00:00Z") })).formatted

console.log(await next()) // INV-2026-00001
console.log(await next()) // INV-2026-00002
```

| Setting | Default | Range |
| --- | --- | --- |
| `padding` | 0 | 0 to 32 digits |
| `reset` | `never` | `never`, `year`, `month`, `day` |
| `periodFormat` | none; required with `reset` | `none`, `compact` (202603), `iso` (2026-03) |
| `timeZone` | `UTC` | any IANA time zone |

## History of a row

Keeps every state of a row, and tells you how it looked at any moment.

```ts
import { encodeExecutionScopeId } from "@xonava/core/domain"
import { reconstructAsOf } from "@xonava/core/temporal"
import { DrizzleD1TemporalHistoryStore } from "@xonava/adapters/drizzle-d1"
import { database } from "./database.js"

const store = new DrizzleD1TemporalHistoryStore<{ price: number }>(database)
const product = { scopeId: encodeExecutionScopeId({ kind: "tenant", tenantId: "t1" }), entityType: "product", entityId: "p1" }

await store.append({ ...product, kind: "created", state: { price: 9 }, occurredAt: new Date("2026-01-01T00:00:00Z") })
await store.append({ ...product, kind: "updated", state: { price: 12 }, occurredAt: new Date("2026-02-01T00:00:00Z") })

const january = await reconstructAsOf(store, product, new Date("2026-01-15T00:00:00Z"))
console.log(january.state?.price, january.revision) // 9 1
```

## Files

Stores a file and a safe description of it. Keep the description in a table of your own.

```ts
import { defineAttachment } from "@xonava/core/storage"
import { InMemoryObjectStore } from "@xonava/adapters/storage"

const files = new InMemoryObjectStore()
const body = new TextEncoder().encode("hello")
const key = "t1/invoices/1.txt"
await files.put({ key, body, contentType: "text/plain", contentLength: body.byteLength })

const attachment = defineAttachment({
  id: "file-1", executionScope: { kind: "tenant", tenantId: "t1" }, object: { key },
  fileName: "invoice.txt", contentType: "text/plain", contentLength: body.byteLength, createdAt: new Date("2026-01-01T00:00:00Z"),
})
console.log(attachment.fileName, attachment.createdAt) // invoice.txt 2026-01-01T00:00:00.000Z
console.log((await files.head({ key }))?.contentLength) // 5
```

For S3 or R2, and for uploads that survive a crash, see [durable uploads](durable-uploads.md).

## Notifications

An inbox for each person.

```ts
import { createCallerContext, type Principal } from "@xonava/core/domain"
import { createNotifications, defineNotification } from "@xonava/core/notifications"
import { createDrizzleD1NotificationStore } from "@xonava/adapters/drizzle-d1"
import { z } from "zod"
import { db } from "./database.js"

const shipped = defineNotification({ type: "order.shipped", version: 1, payload: z.object({ orderId: z.string() }), channels: { inbox: "on" } })
const notifications = createNotifications({ definitions: [shipped], store: createDrizzleD1NotificationStore(db) })

const ada: Principal = { id: "ada", kind: "human", authentication: { kind: "authenticated", method: "password", authenticatedAt: new Date().toISOString() } }
const caller = createCallerContext({ scope: { kind: "tenant", tenantId: "t1" }, principal: ada })

const message = { type: "order.shipped", recipients: ["ada"], payload: { orderId: "o1" }, dedupeKey: "o1" }
await notifications.notify(caller, message)
await notifications.notify(caller, message) // The same key: nothing is added.

const inbox = await notifications.run("list", {}, { request: caller })
console.log(inbox.rows.length, JSON.stringify(inbox.rows[0]?.payload)) // 1 {"orderId":"o1"}
```

Other channels, such as email, go through the outbox: see [notifications](notifications.md).

## Webhooks

Tells the systems of your customers that something happened. Every message is signed, so the receiver knows that it is yours.

```ts
import { getTableColumns } from "drizzle-orm"
import { createCallerContext, type Principal } from "@xonava/core/domain"
import { createFieldEncryption, type FieldKey } from "@xonava/core/encryption"
import { createOperationContext } from "@xonava/core/operation"
import { createWebhooks, webhookOperationKey, type WebhookAction, type WebhookTransport } from "@xonava/core/webhooks"
import { createDrizzleD1WebhookStore, createDrizzleJobStore, createDrizzlePersistenceProvider, DrizzleEntityRegistry, registerWebhookEntities } from "@xonava/adapters/drizzle-d1"
import { createD1FrameworkSchema } from "@xonava/adapters/drizzle-d1/schema"
import { db, session } from "./database.js"

const tables = createD1FrameworkSchema()
const registry = new DrizzleEntityRegistry()
registerWebhookEntities(registry, tables)
// A change of an address and its audit record are written together.
const persistence = createDrizzlePersistenceProvider({ db, registry, auditTable: tables.auditRecords, mutationAssertionTable: tables.idempotencyAssertions })

const key: FieldKey = { id: "k1", material: crypto.getRandomValues(new Uint8Array(32)) }
// For a first try. Take createNodeWebhookTransport() from @xonava/adapters/node to really send.
const transport: WebhookTransport = { send: async () => ({ status: 200 }) }
const scope = { kind: "tenant", tenantId: "t1" } as const
const ada: Principal = { id: "ada", kind: "human", authentication: { kind: "authenticated", method: "password", authenticatedAt: new Date().toISOString() } }
const sender: Principal = { id: "webhooks", kind: "system", authentication: { kind: "authenticated", method: "internal", authenticatedAt: new Date().toISOString() } }

const webhooks = createWebhooks({
  store: createDrizzleD1WebhookStore(db),
  jobs: createDrizzleJobStore(session, { jobsTable: tables.jobs, executionsTable: tables.jobExecutions, columnMap: { jobs: getTableColumns(tables.jobs), executions: getTableColumns(tables.jobExecutions) } }),
  encryption: createFieldEncryption({ keys: { currentKey: async () => key, keyById: async () => key } }),
  transport,
  events: [{ type: "order.created", project: (payload) => payload as Record<string, unknown> }],
  environment: createOperationContext({ persistence }),
  system: ({ tenantId, operationKey, correlationId }) => createCallerContext({ scope: { kind: "tenant", tenantId }, principal: sender, operationKey, correlationId }),
  authorize: ({ operation }) => ({ allowed: operation.request?.identity.subject.id === "ada" }),
})

const as = (action: WebhookAction) => ({ request: createCallerContext({ scope, principal: ada, operationKey: webhookOperationKey(action) }) })
await webhooks.run("endpoints.create", { url: "https://customer.example/hooks", eventTypes: ["order.created"] }, as("endpoints.create"))
const { rows } = await webhooks.run("endpoints.list", {}, as("endpoints.list")) as { rows: { url: string }[] }
console.log(rows[0]?.url) // https://customer.example/hooks
```

How deliveries are sent and received: see [webhooks](webhooks.md).

## Service accounts and API keys

Lets a program sign in with a key instead of a password.

```ts
import { createCallerContext, type Principal } from "@xonava/core/domain"
import { createMachineIdentity, createMachineIdentityStore } from "@xonava/core/machine-identity"
import { supportsSemanticAtomicBatch } from "@xonava/core/persistence"
import { createDrizzlePersistenceProvider, DrizzleEntityRegistry, registerMachineIdentityEntities } from "@xonava/adapters/drizzle-d1"
import { createD1FrameworkSchema } from "@xonava/adapters/drizzle-d1/schema"
import { db } from "./database.js"

const tables = createD1FrameworkSchema()
const registry = new DrizzleEntityRegistry()
registerMachineIdentityEntities(registry, tables)
const provider = createDrizzlePersistenceProvider({ db, registry, auditTable: tables.auditRecords, mutationAssertionTable: tables.idempotencyAssertions })
if (!supportsSemanticAtomicBatch(provider)) throw new Error("Set mutationAssertionTable")

const identity = createMachineIdentity({
  store: createMachineIdentityStore(provider),
  authorize: ({ request }) => request.identity.subject.id === "ada",
  scopes: { operations: ["reports.export"], entities: {} },
})

const ada: Principal = { id: "ada", kind: "human", authentication: { kind: "authenticated", method: "password", authenticatedAt: new Date().toISOString() } }
const admin = createCallerContext({ scope: { kind: "tenant", tenantId: "t1" }, principal: ada })
const account = await identity.createAccount(admin, { name: "nightly-export", owner: "finance" })
const issued = await identity.createKey(admin, { accountId: account.id, scopes: ["operation:reports.export"] })
const apiKey = issued.secret?.reveal() // Shown once. Give it to the program.

const signedIn = await identity.authenticate(apiKey)
console.log(signedIn.account.name) // nightly-export
await identity.revokeKey(admin, { keyId: issued.key.keyId })
console.log(await identity.authenticate(apiKey).catch(() => "refused")) // refused
```

What a key may do, rotation and limits: see [machine identity](machine-identity.md).

## Approvals

One person asks for a change, another one allows it, and only then does it run.

```ts
import { createApprovalService } from "@xonava/core/approval"
import { createCallerContext, type Principal } from "@xonava/core/domain"
import { createOperation, createOperationContext } from "@xonava/core/operation"
import { checkCommand, updateCommand, type VersionedEntityDescriptor } from "@xonava/core/persistence"
import { createUnrestrictedMutationPlan } from "@xonava/core/security"
import { createDrizzleAuditSinkFactory, createDrizzlePersistenceProvider, DrizzleEntityRegistry, registerD1ApprovalEntities } from "@xonava/adapters/drizzle-d1"
import { createD1FrameworkSchema } from "@xonava/adapters/drizzle-d1/schema"
import { integer, sqliteTable, text } from "drizzle-orm/sqlite-core"
import { z } from "zod"
import { database, db } from "./database.js"

// Your own table, and the change that needs a second person.
await database.prepare("CREATE TABLE accounts (id TEXT PRIMARY KEY, credit_limit INTEGER NOT NULL, version INTEGER NOT NULL)").run()
await database.prepare("INSERT INTO accounts VALUES ('a1', 100, 1)").run()
const accounts = sqliteTable("accounts", { id: text("id").primaryKey(), creditLimit: integer("credit_limit").notNull(), version: integer("version").notNull() })
type Account = { id: string; creditLimit: number; version: number }
const ACCOUNT: VersionedEntityDescriptor<Account> = {
  name: "account", primaryKey: "id", versionField: "version",
  fields: { id: { type: "string" }, creditLimit: { type: "integer" }, version: { type: "integer" } },
}

const registry = registerD1ApprovalEntities(new DrizzleEntityRegistry()).register(ACCOUNT, accounts, { id: accounts.id, creditLimit: accounts.creditLimit, version: accounts.version })
const tables = createD1FrameworkSchema()
const persistence = createDrizzlePersistenceProvider({ db, registry, auditTable: tables.auditRecords, mutationAssertionTable: tables.idempotencyAssertions })

const versionOf = async (id: string) => {
  const account = await persistence.repository<Account, string>(ACCOUNT).findById(id)
  if (account === null) throw new Error("No such account")
  return account.version
}
const input = z.object({ accountId: z.string(), creditLimit: z.number().int().min(0) })
const setCreditLimit = createOperation<z.infer<typeof input>, null>({
  key: "accounts.setCreditLimit", kind: "mutation", idempotency: { mode: "required" }, atomicity: { kind: "atomic-batch" }, commands: "semantic",
  authorization: { authorize: async ({ operation: { request } }) => (request === undefined ? { allowed: false } : { allowed: true, plan: createUnrestrictedMutationPlan({ identity: request.identity, scope: request.scope, writableFields: new Set(["creditLimit"]) }) }) },
  audit: { action: "account.limit", resourceType: "account", auditGuarantee: "atomic", resolveResourceId: ({ input }) => input.accountId },
  approval: {
    input, definitionVersion: 1, expiresInMs: 86_400_000, requiredApprovals: () => 1,
    capture: async ({ input }) => ({ resourceType: "account", resourceId: input.accountId, version: await versionOf(input.accountId) }),
    // Refuses if the account changed after the approval.
    batchGuard: ({ target }) => [checkCommand({ entity: ACCOUNT, id: target.resourceId, expectedVersion: Number(target.version) })],
  },
  prepare: async ({ input }) => ({ commands: [updateCommand({ entity: ACCOUNT, id: input.accountId, values: { creditLimit: input.creditLimit }, expectedVersion: await versionOf(input.accountId) })], result: null }),
})

const callerOf = (id: string, operationKey?: string) => {
  const principal: Principal = { id, kind: "human", authentication: { kind: "authenticated", method: "password", authenticatedAt: "2026-01-01T00:00:00Z" } }
  return createCallerContext({ scope: { kind: "tenant", tenantId: "t1" }, principal, ...(operationKey === undefined ? {} : { operationKey }) })
}
const as = (id: string) => createOperationContext({ persistence, auditSinkFactory: createDrizzleAuditSinkFactory(tables.auditRecords), request: callerOf(id) })
const approvals = createApprovalService({
  operations: [setCreditLimit.definition],
  authorize: ({ action, operation }) => action !== "approve" || operation.request?.identity.actor.id === "bob",
  resolveIdentity: async ({ identity, operationKey }) => ({ request: callerOf(identity.actor.id, operationKey), enforceAbac: null }),
})

const proposal = await approvals.propose(as("ada"), { operationKey: "accounts.setCreditLimit", input: { accountId: "a1", creditLimit: 500 } })
const reviewed = { approvalId: proposal.id, inputDigest: proposal.inputDigest }
console.log(await approvals.approve(as("ada"), reviewed).then(() => "approved", () => "refused")) // refused
await approvals.approve(as("bob"), reviewed)
await approvals.apply(as("ada"), reviewed)
console.log((await database.prepare("SELECT credit_limit FROM accounts").first<{ credit_limit: number }>())?.credit_limit) // 500
```

An approval holds back a change, so this domain always works with an [operation](create-an-operation.md): the piece of code that makes the change. See [approvals](approvals.md).

## Advanced

### What the caller is trusted for

`createCallerContext({ scope, principal })` builds the context that the domains expect. It says who calls and where. It grants nothing: service accounts, webhooks and approvals still ask your `authorize` function on every call. It believes what you pass, so pass only a scope and a principal that your own code has checked, never values from a request body. An API key principal must be the object that `authenticate()` returned; a copy is refused.

| Setting | Default | Meaning |
| --- | --- | --- |
| `scope` | none, required | Whose data it is |
| `principal` | none, required | Who acts |
| `operationKey` | a neutral key | The one operation the context may run. Needed for webhook management and `createOperation(...).run` |
| `correlationId` | a new one | Ties records of the same work together |
| `signal` | never aborts | Stops the work |

### Work and its record together

Alone, `audit.write`, `store.append` and `notifications.notify(caller, ...)` write at once. If your process stops between your own change and this write, one of them is missing. To commit both together, do the work in an [operation](create-an-operation.md).

### Who a job runs for

Jobs, schedules and workflows store the person or program they run for (`authority`). A worker refuses one that has none. `createDurableExecutionAuthority` accepts only a context made by `createCallerContext` or by a route.

### What an import loads

`events`, `sequence`, `temporal` and `storage` load none of the code that runs operations. `webhooks`, `machine-identity` and `approval` do load it: each change they make is checked, written and audited as one operation. The numbers are in `scripts/verification/loadedFilesBudget.json`.

### How these examples are checked

The build packs the packages as they are published, installs them in an empty directory, and compiles and runs every program on this page there.
