import { ConflictError, evaluatePredicate, type PredicateNode } from "@xonava/core/domain"
import type { AuditRecord } from "@xonava/core/events"
import { normalizeAtomicBatchCommand, persistenceRoot, type AtomicBatchCommand, type PersistenceProvider } from "@xonava/core/persistence"

type Row = Record<string, unknown>
interface State { tables: Record<string, Row[]>; audit: AuditRecord[] }

/**
 * An in-memory provider with repositories, serialized transactions and semantic batches over one state, so a rolled-back or
 * failed unit leaves nothing: enough to run the approval service in a test. `transactions: false` behaves as D1 does.
 */
export function createInMemoryApprovalProvider(options: { transactions?: boolean } = {}) {
  const interactive = options.transactions !== false
  let state: State = { tables: {}, audit: [] }
  let queue: Promise<unknown> = Promise.resolve()
  const exclusive = <T>(work: () => Promise<T>): Promise<T> => {
    const next = queue.then(work, work)
    queue = next.catch(() => undefined)
    return next
  }
  const table = (from: State, entity: { name: string }): Row[] => from.tables[entity.name] ??= []
  const matches = (row: Row, filter: PredicateNode | undefined) => filter === undefined || evaluatePredicate(row, filter)

  const repositoryOver = (current: () => State, entity: { name: string; primaryKey?: string; versionField?: string }) => {
    const key = entity.primaryKey ?? "id"
    const rows = () => table(current(), entity)
    const bump = (row: Row, data: Row) => Object.assign(row, data, entity.versionField ? { [entity.versionField]: (row[entity.versionField] as number) + 1 } : {})
    return {
      findById: async (id: unknown) => structuredClone(rows().find((row) => row[key] === id) ?? null),
      findOneWhere: async (filter: PredicateNode) => structuredClone(rows().find((row) => matches(row, filter)) ?? null),
      findMany: async (query: { filter?: PredicateNode; sort?: { field: string; direction: string }[]; pagination?: { page: number; pageSize: number } } = {}) => {
        let found = rows().filter((row) => matches(row, query.filter))
        for (const sort of query.sort ?? []) found = [...found].sort((a, b) => ((a[sort.field] as number) - (b[sort.field] as number)) * (sort.direction === "asc" ? 1 : -1))
        const { page, pageSize } = query.pagination ?? { page: 1, pageSize: 100 }
        return { rows: structuredClone(found.slice((page - 1) * pageSize, page * pageSize)), page, pageSize }
      },
      insert: async (data: Row) => {
        if (rows().some((row) => row[key] === data[key])) throw new ConflictError("duplicate")
        rows().push(structuredClone(data))
        return data
      },
      update: async (id: unknown, data: Row, expected?: { optimisticConcurrency?: { expectedVersion: number } }) => {
        const row = rows().find((candidate) => candidate[key] === id)
        const version = expected?.optimisticConcurrency?.expectedVersion
        if (!row || (version !== undefined && row[entity.versionField!] !== version)) throw new ConflictError("stale")
        return structuredClone(bump(row, data))
      },
      updateOneWhere: async (filter: PredicateNode, data: Row) => {
        const row = rows().find((candidate) => matches(candidate, filter))
        if (row) bump(row, data)
        return { updatedCount: row ? 1 : 0 }
      },
      updateOneWhereReturning: async (filter: PredicateNode, data: Row, expected?: { optimisticConcurrency?: { expectedVersion: number } }) => {
        const version = expected?.optimisticConcurrency?.expectedVersion
        const row = rows().find((candidate) => matches(candidate, filter) && (version === undefined || candidate[entity.versionField!] === version))
        return row ? structuredClone(bump(row, data)) : null
      },
      delete: async (id: unknown) => { current().tables[entity.name] = rows().filter((row) => row[key] !== id) },
      deleteWhere: async (filter: PredicateNode) => {
        const before = rows().length
        current().tables[entity.name] = rows().filter((row) => !matches(row, filter))
        return { deletedCount: before - rows().length }
      },
    }
  }

  const applyCommand = (draft: State, command: AtomicBatchCommand) => {
    if (command.kind === "audit") { draft.audit.push(command.record); return }
    if (command.kind !== "insert" && command.kind !== "update" && command.kind !== "delete" && command.kind !== "check") return
    const rows = table(draft, command.entity)
    const key = command.entity.primaryKey
    if (command.kind === "insert") {
      if (rows.some((row) => row[key] === command.values[key])) throw new ConflictError("duplicate")
      rows.push({ ...command.values })
      return
    }
    const row = rows.find((candidate) => candidate[key] === command.id)
    const version = command.entity.versionField
    if (!row || !matches(row, command.condition) || (command.expectedVersion !== undefined && row[version!] !== command.expectedVersion)) {
      throw new ConflictError("missed", { reason: "semantic-batch-miss" })
    }
    if (command.kind === "update") Object.assign(row, command.values, version ? { [version]: (row[version] as number) + 1 } : {})
  }

  const capabilities = { interactiveTransactions: interactive, atomicBatch: false, semanticAtomicBatch: true, returningInsert: true, readSessions: false, jsonQueries: false, exactDecimal: false, persistentConnection: false }
  const writers = new WeakMap<object, (record: AuditRecord) => void>()
  const provider = (current: () => State): PersistenceProvider => {
    const view: PersistenceProvider = {
      dialect: "memory", capabilities,
      repository: ((entity: { name: string }) => repositoryOver(current, entity)) as PersistenceProvider["repository"],
      executeSemanticAtomicBatch: (items: readonly AtomicBatchCommand[]) => exclusive(async () => {
        const draft = structuredClone(state)
        const results = items.map((item) => normalizeAtomicBatchCommand(item)).map((command) => { applyCommand(draft, command); return { kind: command.kind, result: { affectedRows: 1 } } })
        state = draft
        return results
      }),
      ...(interactive ? {
        runInTransaction: <T>(work: (scoped: PersistenceProvider) => Promise<T>, transaction?: unknown) => exclusive(async () => {
          transactions.push(transaction)
          const draft = structuredClone(state)
          const result = await work(provider(() => draft))
          state = draft
          return result
        }),
      } : {}),
    } as PersistenceProvider
    writers.set(persistenceRoot(view).key, (record) => { current().audit.push(record) })
    return view
  }
  const transactions: unknown[] = []
  const root = provider(() => state)
  return {
    persistence: root,
    transactions,
    auditSinkFactory: { create: (persistence: PersistenceProvider) => ({ write: async (record: AuditRecord) => { writers.get(persistenceRoot(persistence).key)!(record) } }) },
    rows: (name: string): Row[] => state.tables[name] ?? [],
    audit: (): AuditRecord[] => state.audit,
  }
}
