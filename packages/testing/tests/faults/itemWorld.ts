import type { LiveBus } from "@xonava/core/live"
import { and, eq, getTableColumns } from "drizzle-orm"
import { integer, sqliteTable, text } from "drizzle-orm/sqlite-core"
import { z } from "zod"
import { bindAbacSecurityDigest, ConflictError, Predicate, type RequestContext } from "@xonava/core/domain"
import type { CacheAdapter } from "@xonava/core/cache"
import { defineEntity } from "@xonava/core/entity"
import type { AuditSink, IdempotencyCommitItem, OutboxRecord, OutboxSink, TransactionalIdempotencyPort } from "@xonava/core/events"
import type { EntityDescriptor, PersistenceProvider, VersionedEntityDescriptor } from "@xonava/core/persistence"
import { createDbTagGenerationStore, InMemoryCacheAdapter, InMemoryRateLimitStore, SharedGenerationCacheAdapter } from "@xonava/adapters/cache"
import { createDrizzleD1IdempotencyStore, createDrizzlePersistenceProvider, DrizzleAuditSink, DrizzleEntityRegistry, DrizzleOutboxSink } from "@xonava/adapters/drizzle-d1"
import { createD1FrameworkSchema } from "@xonava/adapters/drizzle-d1/schema"
import { CRUD, type CrudRuntime } from "@xonava/adapters/http"
import { allowAllModuleFacts, canonicalRequestNormalization, trustedSession } from "../../../adapters/src/http/__tests__/canonicalRequest"
import { cursorIntegrity } from "../../../adapters/src/http/__tests__/publicReadFixture"
import { encodeResourceVersion, serializeInvalidations } from "../../../adapters/src/drizzle-shared/idempotency"
import { openDatabase, type Database } from "./database"
import type { Outcome } from "./explore"
import type { PortSpec, Recorder } from "./recorder"

/**
 * One entity served by the real handlers over the real stores of the D1 adapter, on an in-process SQLite. `batch` commits as D1
 * does, in one atomic batch; `transaction` commits as PostgreSQL and MySQL do, in one interactive transaction.
 */
export type Commit = "batch" | "transaction"

export const TENANT = "tenant-1"
export const MODULE = "faults.items"
export const ITEM_ID = "00000000-0000-7000-8000-000000000001"
export const tables = createD1FrameworkSchema()
export interface Item { id: string; tenantId: string; name: string; owner: string; version: number }
export const ITEM: VersionedEntityDescriptor<Item> = {
  name: "item", primaryKey: "id", tenantField: "tenantId", versionField: "version",
  fields: { id: { type: "string" }, tenantId: { type: "string" }, name: { type: "string" }, owner: { type: "string" }, version: { type: "number" } },
}
export const items = sqliteTable("items", { id: text("id").primaryKey(), tenantId: text("tenant_id").notNull(), name: text("name").notNull(), owner: text("owner").notNull(), version: integer("version").notNull() })
const ITEMS_SQL = "CREATE TABLE items (id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL, name TEXT NOT NULL, owner TEXT NOT NULL, version INTEGER NOT NULL)"

/** The table of the bulk import: unique per tenant and sku. */
export const bulkItems = sqliteTable("bulk_items", { id: text("id").primaryKey(), tenantId: text("tenant_id").notNull(), sku: text("sku").notNull(), name: text("name").notNull(), qty: integer("qty").notNull(), secret: text("secret"), owner: text("owner").notNull(), version: integer("version").notNull().default(1) })
const BULK_ITEMS_SQL = "CREATE TABLE bulk_items (id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL, sku TEXT NOT NULL, name TEXT NOT NULL, qty INTEGER NOT NULL, secret TEXT, owner TEXT NOT NULL, version INTEGER NOT NULL DEFAULT 1)"

let shared: Promise<Database> | undefined
/** The database of this test file, emptied. */
export async function emptyDatabase(): Promise<Database> {
  const database = await (shared ??= openDatabase([ITEMS_SQL, BULK_ITEMS_SQL, "CREATE UNIQUE INDEX bulk_items_sku ON bulk_items (tenant_id, sku)"]))
  database.reset()
  return database
}

const outboxRow = (record: OutboxRecord) => ({ eventType: record.type, eventVersion: record.version, aggregateType: record.aggregateType, aggregateId: record.aggregateId, payload: record.payload, occurredAt: record.occurredAt })

/** The interfaces of the port-class table each recorded object implements. */
const REPOSITORY_PORTS = ["VersionedRepository", "UnversionedRepository", "ConditionalReturningRepository", "PessimisticLockingRepository", "StreamingReadRepository"]
const repositorySpec = (args: readonly unknown[]): PortSpec => ({ name: `repository(${(args[0] as EntityDescriptor<unknown>).name})`, ports: REPOSITORY_PORTS })
export const PERSISTENCE: PortSpec = {
  name: "persistence", ports: ["PersistenceProvider", "InteractiveTransactionProvider", "SemanticAtomicBatchProvider", "AtomicBatchProvider", "TenantScopedAtomicBatchCommandProvider"],
  returns: { repository: repositorySpec },
  passes: { runInTransaction: { name: "transaction", ports: ["PersistenceProvider"], returns: { repository: repositorySpec } } },
}

/** Rows the caller may read and write: all but those of "locked". */
export function itemBundle(moduleKey: string) {
  return bindAbacSecurityDigest({
    mode: "platform", moduleKey,
    policies: [{
      source: { policyId: "items-allow", scopeType: "platform_default" }, moduleKey, effect: "allow", priority: 1,
      payload: { actions: ["read", "create", "update", "delete", "manage", "rename"], capabilities: ["manage"], conditions: { version: 2, systemScope: { logic: "AND", conditions: [] }, userFilters: { logic: "AND", conditions: [] } } },
      compiledConditions: Predicate.neq("owner", "locked"),
    }],
    context: {}, defaultEffect: "deny", cacheScopeKey: "not-locked",
    fieldCatalog: { owner: { key: "owner", type: "string", operators: ["equals"] } },
  } as never)
}

/** The D1 receipts, committed by an interactive transaction instead of a batch. */
function transactionalReceipts(database: Database): TransactionalIdempotencyPort<unknown> {
  const store = createDrizzleD1IdempotencyStore<unknown>(database.db as never, tables.idempotencyReceipts)
  const { idempotencyReceipts: receipts } = tables
  return {
    acquire: (request) => store.acquire(request), renew: (lease) => store.renew(lease), complete: (completion) => store.complete(completion), abandon: (lease) => store.abandon!(lease),
    markCommittedInTransaction: async (receipt: IdempotencyCommitItem) => {
      const marked = await database.db.update(receipts).set({
        status: "business-committed", resourceEntity: receipt.resource?.entity ?? null, resourceId: receipt.resource?.id ?? null, resourceVersion: receipt.resource?.version == null ? null : encodeResourceVersion(receipt.resource.version),
        pendingInvalidations: serializeInvalidations(receipt.invalidations),
      }).where(and(eq(receipts.scope, receipt.scope), eq(receipts.key, receipt.key), eq(receipts.token, receipt.token), eq(receipts.status, "in-progress")))
      if (marked.meta.changes !== 1) throw new ConflictError("the reservation was lost")
    },
  }
}

export interface ItemWorldOptions {
  readonly commit?: Commit
  /** Overrides of the entity definition. */
  readonly entity?: Record<string, unknown>
  readonly audit?: Record<string, unknown> | false
  /** The provider of the entity's descriptors, for flows with tables of their own. */
  readonly register?: (registry: DrizzleEntityRegistry) => void
  /** Signals every write to live clients over this bus. */
  readonly live?: (database: Database) => LiveBus
}

export async function itemWorld(recorder: Recorder, options: ItemWorldOptions = {}) {
  const database = await emptyDatabase()
  const commit = options.commit ?? "batch"
  const auditGuarantee = options.audit === false ? undefined : (options.audit?.auditGuarantee as string | undefined) ?? "best-effort"
  const registry = new DrizzleEntityRegistry().register(ITEM, items, getTableColumns(items) as never)
  options.register?.(registry)
  const provider = createDrizzlePersistenceProvider({
    db: database.db as never, registry, auditTable: tables.auditRecords, outboxTable: tables.outboxEvents, mapOutboxRecord: outboxRow,
    idempotencyTable: tables.idempotencyReceipts, idempotencyAssertionTable: tables.idempotencyAssertions, mutationAssertionTable: tables.idempotencyAssertions, tagGenerationTable: tables.tagGenerations,
  })
  const interactive: PersistenceProvider = {
    dialect: "sqlite", capabilities: { interactiveTransactions: true, atomicBatch: false, returningInsert: true, durableCodecs: true, maxPageSize: 100, execution: { ...provider.capabilities.execution, "transaction.interactive": { status: "proven" } } } as never,
    repository: provider.repository.bind(provider),
    runInTransaction: (work: (scoped: PersistenceProvider) => Promise<unknown>) => database.transaction(() => work(interactive)),
  } as never
  const persistence = recorder.wrap(commit === "batch" ? provider : interactive, PERSISTENCE)

  const receipts = recorder.wrap(commit === "batch" ? createDrizzleD1IdempotencyStore<unknown>(database.db as never, tables.idempotencyReceipts) : transactionalReceipts(database), {
    name: "idempotency", ports: [commit === "batch" ? "AtomicBatchIdempotencyPort" : "TransactionalIdempotencyPort"],
  })
  const cache: CacheAdapter = recorder.wrap(new SharedGenerationCacheAdapter({ payload: new InMemoryCacheAdapter(), generations: createDbTagGenerationStore({ db: database.db as never, table: tables.tagGenerations }) }), { name: "cache", ports: ["CacheAdapter"] })
  const rateLimits = recorder.wrap(new InMemoryRateLimitStore(), { name: "rateLimit", ports: ["AtomicRateLimitStore"] })
  const telemetry = recorder.wrap({ emit: (event: unknown) => { if (process.env.FAULTS_EVENTS) console.log(JSON.stringify(event)) } }, { name: "telemetry", ports: ["TelemetryPort"] })
  const metrics = recorder.wrap({ record: () => undefined }, { name: "metrics", ports: ["MetricsPort"] })
  const tracing = recorder.wrap({
    startSpan: () => ({ setAttribute: () => undefined, recordError: () => undefined, end: () => undefined }), extract: () => undefined,
    inject: (carrier: { traceparent?: string }) => { carrier.traceparent = "00-00000000000000000000000000000001-0000000000000001-01" },
  }, { name: "tracing", ports: ["TracingPort"], returns: { startSpan: () => ({ name: "span", ports: ["SpanHandle"] }) } })
  const auditSink = (): AuditSink => recorder.wrap<AuditSink>(new DrizzleAuditSink(database.db as never, tables.auditRecords), { name: "audit", ports: ["AuditSink"], ...(auditGuarantee === "best-effort" ? { setting: "best-effort" } : {}) })
  const outboxSink = (): OutboxSink => recorder.wrap<OutboxSink>(new DrizzleOutboxSink(database.db as never, tables.outboxEvents, outboxRow), { name: "outbox", ports: ["OutboxSink"] })

  const entity = defineEntity<Item, Partial<Item>, Partial<Item>>({
    moduleKey: MODULE, entity: ITEM, entityScope: { kind: "tenant" }, policy: { skipCapabilityCheck: true }, cache: { tag: "items", keyPrefix: "items" }, audit: options.audit ?? {},
    validation: { createBody: z.object({ name: z.string(), owner: z.string() }).strict(), updateBody: z.object({ name: z.string() }).partial().strict(), idParams: z.object({ id: z.string() }) },
    filterableColumns: ["owner"], sortableColumns: ["name", "id"], listDefaults: { sortColumn: "id" },
    ...options.entity,
  } as never)
  const deps: CrudRuntime["adapterDeps"] = {
    assertValidCsrf: () => undefined,
    createIdempotencyPort: (() => receipts) as never,
    getRateLimitStore: () => Promise.resolve(rateLimits),
    resolveModuleAuthorizationFacts: (args) => {
      const facts = allowAllModuleFacts(args)
      return { ...facts, enabledModuleActions: { ...facts.enabledModuleActions, [MODULE]: ["read", "create", "update", "delete", "manage", "rename"] } }
    },
    resolveAbacBundle: ({ moduleKey }) => itemBundle(moduleKey),
    telemetry, metrics, tracing,
  }
  const runtime: CrudRuntime = {
    adapterDeps: deps,
    requestNormalization: canonicalRequestNormalization(trustedSession({ kind: "tenant", tenantId: TENANT }), MODULE),
    scope: { scope: "tenant" },
    createPersistence: () => persistence,
    getCacheAdapter: () => Promise.resolve(cache),
    auditSinkFactory: (_context: RequestContext, _persistence?: PersistenceProvider) => auditSink(),
    outboxSinkFactory: () => outboxSink(),
    cursorIntegrity,
    runtimeCapabilities: { deferredExecution: true, cache: true },
    ...(options.live ? { live: { bus: recorder.wrap(options.live(database), { name: "bus", ports: ["LiveBus"] }) } } : {}),
  }
  const crud = CRUD(entity as never, runtime)

  const send = async (route: "list" | "detail" | "create" | "update" | "delete", path: string, init: RequestInit = {}): Promise<Response> => {
    const id = /\/items\/([^/?]+)/.exec(path)?.[1]
    const request = new Request(`https://faults.test${path}`, { ...init, headers: { "content-type": "application/json", ...init.headers } })
    if (route === "detail") return crud.detail(request, { id: id! })
    return crud[route](request, ...(id === undefined ? [] : [{ params: Promise.resolve({ id }) }]) as [])
  }
  /** A read that fills the cache, before the flow starts. */
  const warm = async (route: "list" | "detail", path: string): Promise<void> => {
    const response = await send(route, path)
    if (!response.ok) throw new Error(`the ${route} before the flow failed: ${await response.text()}`)
  }
  return {
    database, persistence, provider, receipts, cache, rateLimits, telemetry, metrics, tracing, auditSink, outboxSink, entity, runtime, crud, send, warm,
    insertItem: (row: Partial<Item> = {}) => database.db.insert(items).values({ id: ITEM_ID, tenantId: TENANT, name: "one", owner: "amy", version: 1, ...row }).run(),
    /** The work and the records that commit with it, as one group; an in-progress reservation is not a saved thing. */
    committed: (audited = true): Record<string, unknown> => ({
      items: database.rows("SELECT * FROM items ORDER BY id"),
      ...(audited ? { audit: database.rows("SELECT action, resource_id, new_value FROM audit_records ORDER BY rowid") } : {}),
      outbox: database.rows("SELECT event_type, aggregate_id, payload FROM outbox_events ORDER BY rowid"),
      receipts: database.rows("SELECT key, resource_id FROM idempotency_receipts WHERE status IN ('business-committed', 'completed') ORDER BY key"),
    }),
    crash: () => { database.dropConnection() },
  }
}
export type ItemWorld = Awaited<ReturnType<typeof itemWorld>>

/** What the client of an HTTP flow sees: status and body. The headers are searched too. */
export async function httpOutcome(response: Response): Promise<Outcome> {
  const body = await response.text()
  let answer: unknown = body
  try { answer = JSON.parse(body) } catch { /* text */ }
  return { ok: response.ok, answer: { status: response.status, body: answer }, wire: `${JSON.stringify([...response.headers])}\n${body}` }
}
