import { OptimisticConcurrencyError, fencingTokensEqual, type FencingToken } from "@xonava/core/domain"
import { scheduleFence } from "../src/fence-fixtures"
import { createMemoryJobStore, createReservingMemoryJobStore } from "./memoryJobStores"
import type { AtomicBatchPlan, EntityDescriptor, PersistenceProvider, UnversionedRepository } from "@xonava/core/persistence"
import { pageInMemoryRows } from "./inMemoryPaging"
import {
  runAtomicBatchContractTests,
  runJobStoreConcurrencyContractTests,
  runJobStoreReserveStartContractTests,
  runOutboxConcurrencyContractTests,
  runPersistenceProviderContractTests,
  runScheduleConcurrencyContractTests,
  runReleaseInvariantTests,
} from "../src/index"
import { createTenantScopedPersistenceProvider } from "@xonava/core/persistence"
import type { JobStore, ScheduleStore, StoredJob } from "@xonava/core/execution"
import type { FencedScheduleClaim } from "@xonava/core/execution"
import type { OutboxRecord, OutboxSink } from "@xonava/core/events"

const auditRecord = {
  id: "audit-contract-1",
  occurredAt: new Date("2026-01-01T00:00:00.000Z"),
  action: "create" as const,
  resourceType: "framework_contract_rows",
  resourceId: "row-1",
  actor: {
    id: "user-1",
    kind: "human" as const,
    authentication: {
      kind: "authenticated" as const,
      method: "contract-test",
      authenticatedAt: "2026-09-10T00:00:00.000Z",
    },
  },
  tenantId: "tenant-a",
  oldValue: null,
  newValue: { value: "created" },
}

interface Row {
  id: string
  name: string
  value: number
  tenantId?: string
  version?: number
}

type Command = { kind: "write"; id: string }

function createMemoryProvider(): PersistenceProvider {
  const rows = new Map<string, Row>()
  let nextId = 0

  const provider: PersistenceProvider = {
    dialect: "memory",
    capabilities: {
      interactiveTransactions: false,
      atomicBatch: true,
      returningInsert: false,
      readSessions: false,
      jsonQueries: false,
      exactDecimal: false,
      persistentConnection: false,
    },
    repository<T, TId = string>(entity: EntityDescriptor<T>): UnversionedRepository<T, TId> {
      const primaryKey = String(entity.primaryKey ?? "id") as keyof T
      const versionField = entity.versionField as keyof T | undefined
      const matches = (row: T, filter: unknown): boolean => {
        if (!filter || typeof filter !== "object") return true
        const node = filter as { kind?: string; field?: string; op?: string; value?: unknown; filters?: unknown[]; filter?: unknown }
        if (node.kind === "condition" && node.op === "in") return (node.value as unknown[]).includes(row[node.field as keyof T])
        if (node.kind === "condition") return node.op === "eq" && row[node.field as keyof T] === node.value
        if (node.kind === "and") return (node.filters ?? []).every((child) => matches(row, child))
        if (node.kind === "or") return (node.filters ?? []).some((child) => matches(row, child))
        if (node.kind === "not") return !matches(row, node.filter)
        if (node.kind === "literal") return node.value === true
        return true
      }
      const repo: UnversionedRepository<T, string> = {
        findById: async (id) => rows.get(id) as T | undefined ?? null,
        findOneWhere: async (filter) => Array.from(rows.values()).find((row) => matches(row as T, filter)) as T | undefined ?? null,
        findMany: async (options) => {
          const filtered = Array.from(rows.values()).filter((row) => matches(row as T, options?.filter))
          return pageInMemoryRows(filtered as T[], options, filtered.length)
        },
        insert: async (data) => {
          const id = String(data[primaryKey] ?? `row-${++nextId}`)
          const row = { ...data, [primaryKey]: id } as T
          if (versionField && row[versionField] === undefined) row[versionField] = 1 as T[keyof T]
          rows.set(id, row as unknown as Row)
          return row
        },
        update: async (id, data, updateOptions) => {
          const current = rows.get(id) as T | undefined
          if (!current) throw new Error("not found")
          if (Object.prototype.hasOwnProperty.call(data, "version")) throw new Error("version is framework-owned")
          if (versionField && updateOptions?.optimisticConcurrency && current[versionField] !== updateOptions.optimisticConcurrency.expectedVersion) {
            throw new OptimisticConcurrencyError("stale version")
          }
          const row = { ...current, ...data }
          if (versionField && updateOptions?.optimisticConcurrency) row[versionField] = Number(current[versionField]) + 1 as T[keyof T]
          rows.set(id, row as unknown as Row)
          return row
        },
        updateOneWhere: async (filter, data, updateOptions) => {
          if (Object.prototype.hasOwnProperty.call(data, "version")) throw new Error("version is framework-owned")
          const row = Array.from(rows.values()).find((candidate) => matches(candidate as unknown as T, filter))
          if (!row) return { updatedCount: 0 }
          await repo.update(row.id, data, updateOptions)
          return { updatedCount: 1 }
        },
        updateOneWhereReturning: async (filter, data, updateOptions) => {
          if (Object.prototype.hasOwnProperty.call(data, "version")) throw new Error("version is framework-owned")
          const row = Array.from(rows.values()).find((candidate) => matches(candidate as unknown as T, filter))
          if (!row) return null
          return repo.update(row.id, data, updateOptions)
        },
        deleteWhere: async (filter, deleteOptions) => {
          if (filter.kind === "and" && filter.filters.length === 0) throw new Error("all-row predicate rejected")
          const ids = Array.from(rows.values()).filter((row) => matches(row as unknown as T, filter)).map((row) => row.id)
          const expectedVersion = deleteOptions?.optimisticConcurrency?.expectedVersion
          if (expectedVersion !== undefined && ids.some((id) => rows.get(id)?.version !== expectedVersion)) {
            throw new OptimisticConcurrencyError("stale version")
          }
          ids.forEach((id) => rows.delete(id))
          return { deletedCount: ids.length }
        },
        delete: async (id, deleteOptions) => {
          const row = rows.get(id)
          if (deleteOptions?.optimisticConcurrency && row?.version !== deleteOptions.optimisticConcurrency.expectedVersion) throw new OptimisticConcurrencyError("stale version")
          rows.delete(id)
        },
      }
      return repo as UnversionedRepository<T, TId>
    },
  }
  return provider
}

function createTenantProvider(provider: PersistenceProvider, tenantId: string): PersistenceProvider {
  return createTenantScopedPersistenceProvider(provider, tenantId)
}

function createMemoryScheduleStore(): ScheduleStore {
  const now = new Date("2026-08-10T12:00:00.000Z")
  let claimToken = ""
  let leaseExpiresAt = 0
  let owner = ""
  let nextToken = 0
  const held = (fence: { resource: string; owner: string; token: string }): boolean => fencingTokensEqual(fence, scheduleFence("schedule-1", owner, claimToken))
  const claim = (token: string): FencedScheduleClaim => ({
    scheduleId: "schedule-1", scope: "platform", executionScope: { kind: "platform", platformKey: "default" }, jobType: "contract.job", jobVersion: 1, tenantId: null, payload: "{}", cronExpression: "* * * * *", timezone: "UTC",
    overlapPolicy: { type: "allow" }, misfirePolicy: { type: "fire_now" }, nextRunAt: now, lastRunAt: null, lastStatus: "running", consecutiveFailures: 0, fence: scheduleFence("schedule-1", owner, token),
  })
  return {
    claimDueSchedules: async ({ workerId, leaseDurationMs, now: requestedNow = now }) => {
      if (leaseExpiresAt > requestedNow.getTime()) return []
      owner = workerId
      claimToken = `schedule-claim-${++nextToken}`
      leaseExpiresAt = requestedNow.getTime() + leaseDurationMs
      return [claim(claimToken)]
    },
    renewScheduleLease: async ({ fence, now: requestedNow, extendByMs }) => {
      if (!held(fence) || leaseExpiresAt <= requestedNow.getTime()) return false
      leaseExpiresAt = requestedNow.getTime() + extendByMs
      return true
    },
    advanceSchedule: async ({ fence }) => held(fence),
    releaseSchedule: async ({ fence }) => {
      const applied = held(fence)
      if (applied) leaseExpiresAt = 0
      return applied
    },
  }
}

function createMemoryOutboxSink(): OutboxSink {
  const records = new Map<string, string>()
  return {
    append: async (record) => {
      const fingerprint = JSON.stringify({ type: record.type, version: record.version, tenantId: record.tenantId ?? null, aggregateType: record.aggregateType, aggregateId: record.aggregateId, payload: record.payload })
      const existing = records.get(`${record.tenantId ?? "platform"}:${record.idempotencyKey}`)
      if (existing && existing !== fingerprint) throw new Error("fingerprint conflict")
      records.set(`${record.tenantId ?? "platform"}:${record.idempotencyKey}`, fingerprint)
    },
  }
}

runPersistenceProviderContractTests("local memory provider", {
  createProvider: createMemoryProvider,
  createTenantProvider,
})

runAtomicBatchContractTests("local memory provider", {
  createProvider: createMemoryProvider,
  createAtomicProvider: (provider) => ({
    ...provider,
    capabilities: { ...provider.capabilities, atomicBatch: true, atomicBatchScope: "unscoped" as const },
     executeAtomicBatch: async (plan) => plan.items.map((item) => ({
       kind: item.kind,
       result: item.kind === "command" ? item.command : item.kind === "idempotency" ? item.commit : item.kind === "cache-generation" ? item.tag : item.record,
     })),
  }),
  createAtomicPlan: (): AtomicBatchPlan<Command> => ({ items: [
    { kind: "command", command: { kind: "write", id: "row-1" } },
    { kind: "audit", record: auditRecord },
    { kind: "outbox", record: { kind: "internal", id: "outbox-1", type: "row.created", version: 1, scope: { kind: "platform", platformKey: "test" }, scopeId: "fscope:v1:eyJraW5kIjoicGxhdGZvcm0iLCJwbGF0Zm9ybUtleSI6InRlc3QifQ" as never, aggregateType: "row", aggregateId: "row-1", payload: {}, idempotencyKey: "row-1", occurredAt: new Date("2026-01-01T00:00:00.000Z") } },
  ] }),
})

const concurrencyRecord: OutboxRecord = { kind: "internal",
  id: "outbox-contract-1", type: "row.created", version: 1, tenantId: "tenant-a", scope: { kind: "tenant", tenantId: "tenant-a" }, scopeId: "fscope:v1:eyJraW5kIjoidGVuYW50IiwidGVuYW50SWQiOiJ0ZW5hbnQtYSJ9" as never, aggregateType: "row", aggregateId: "row-1", payload: { value: "created" }, idempotencyKey: "row-1-created", occurredAt: new Date("2026-01-01T00:00:00.000Z"),
}

runJobStoreConcurrencyContractTests("local memory reserve/start job store", { createStore: createReservingMemoryJobStore })
runJobStoreReserveStartContractTests("local memory reserve/start job store", { createStore: createReservingMemoryJobStore })
runScheduleConcurrencyContractTests("local memory schedule store", { createStore: createMemoryScheduleStore })
runOutboxConcurrencyContractTests("local memory outbox", { createSink: createMemoryOutboxSink, record: concurrencyRecord, conflictingRecord: { ...concurrencyRecord, aggregateId: "row-2" } })
runReleaseInvariantTests("local deterministic harness")
