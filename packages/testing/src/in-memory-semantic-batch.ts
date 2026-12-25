import { ConflictError, ValidationError, evaluatePredicate } from "@xonava/core/domain"
import { NOTIFICATION_ENTITY, NOTIFICATION_UNIQUE_FIELDS } from "@xonava/core/notifications"
import {
  assertDurableCommand,
  normalizeAtomicBatchCommand,
  type DurableCodecEntity,
  type AtomicBatchCommand,
  type AtomicBatchCommandResult,
  type SemanticAtomicBatchProvider,
} from "@xonava/core/persistence"

export type InMemoryRow = Record<string, unknown>

interface State {
  tables: Map<string, InMemoryRow[]>
  audit: unknown[]
  outbox: unknown[]
  idempotency: unknown[]
  cacheGenerations: string[]
}

export interface InMemorySemanticBatchProvider extends SemanticAtomicBatchProvider {
  /**
   * Registers an entity's descriptor (its fields and durable codecs), as the Drizzle providers' registries do: the commands of a
   * registered entity are checked with the same durable-codec rules (`assertDurableCommand`) before anything is applied.
   */
  register(entity: DurableCodecEntity): void
  /** Replaces the rows of an entity (test setup). */
  seed(entityName: string, rows: readonly InMemoryRow[]): void
  /** A copy of the committed rows of an entity. */
  rows(entityName: string): InMemoryRow[]
  /** Copies of the committed audit, outbox and idempotency-commit records and cache generation tags. */
  committed(): { audit: unknown[]; outbox: unknown[]; idempotency: unknown[]; cacheGenerations: string[] }
  /** Number of `executeSemanticAtomicBatch` calls that reached the apply step. */
  readonly executions: number
}

const clone = <T>(value: T): T => structuredClone(value)
const keyOf = (entity: { namespace?: string; name: string }): string => `${entity.namespace ?? ""}.${entity.name}`

/**
 * The reference semantic atomic-batch provider: applies a command list to a private copy of the state and publishes
 * it only if every command succeeded (all or nothing). Every command is re-validated first, so a hand-built or
 * mutated value is refused before anything is written. A conditional update, delete or check whose row, condition or
 * expected version does not match throws `ConflictError` and discards the whole batch.
 */
export function createInMemorySemanticBatchProvider(): InMemorySemanticBatchProvider {
  let committed: State = { tables: new Map(), audit: [], outbox: [], idempotency: [], cacheGenerations: [] }
  let executions = 0
  const registered = new Map<string, DurableCodecEntity>()
  const provider: InMemorySemanticBatchProvider = {
    dialect: "memory",
    capabilities: {
      interactiveTransactions: false, atomicBatch: false, semanticAtomicBatch: true, returningInsert: false, readSessions: false,
      jsonQueries: false, exactDecimal: false, persistentConnection: false,
    },
    repository: () => { throw new Error("The in-memory semantic batch provider has no repository.") },
    get executions() { return executions },
    register(entity) { registered.set(entity.name, entity) },
    seed(entityName, rows) { committed.tables.set(`.${entityName}`, rows.map(clone)) },
    rows(entityName) { return (committed.tables.get(`.${entityName}`) ?? []).map(clone) },
    committed() { return clone({ audit: committed.audit, outbox: committed.outbox, idempotency: committed.idempotency, cacheGenerations: committed.cacheGenerations }) },
    async executeSemanticAtomicBatch(items) {
      // Validate the whole list before touching any state.
      const commands: AtomicBatchCommand[] = items.map((item) => normalizeAtomicBatchCommand(item))
      for (const command of commands) {
        if (command.kind !== "insert" && command.kind !== "update" && command.kind !== "delete" && command.kind !== "check") continue
        const entity = registered.get(command.entity.name)
        if (entity !== undefined) assertDurableCommand(entity, command)
      }
      executions++
      const draft: State = {
        tables: new Map([...committed.tables].map(([name, rows]) => [name, rows.map(clone)])),
        audit: [...committed.audit], outbox: [...committed.outbox], idempotency: [...committed.idempotency], cacheGenerations: [...committed.cacheGenerations],
      }
      const results: AtomicBatchCommandResult[] = commands.map((command) => ({ kind: command.kind, result: apply(draft, command) }))
      committed = draft
      return results
    },
  }
  return provider
}

function apply(state: State, command: AtomicBatchCommand): unknown {
  switch (command.kind) {
    case "audit": state.audit.push(clone(command.record)); return { applied: true }
    case "outbox": state.outbox.push(clone(command.record)); return { applied: true }
    case "idempotencyCommit": state.idempotency.push(clone(command.commit)); return { applied: true }
    case "cacheGeneration": state.cacheGenerations.push(command.tag); return { applied: true }
    case "insert": {
      const table = tableOf(state, command.entity)
      const pk = command.entity.primaryKey
      const id = command.values[pk]
      if (id === undefined) throw new ValidationError(`Insert into ${command.entity.name} must set its primary key "${pk}".`)
      if (command.entity.name === NOTIFICATION_ENTITY.name && table.some((row) => NOTIFICATION_UNIQUE_FIELDS.every((field) => row[field] === command.values[field]))) return { affectedRows: 0 }
      if (table.some((row) => row[pk] === id)) throw new ConflictError(`A ${command.entity.name} row with this primary key already exists.`)
      const row: InMemoryRow = clone({ ...command.values })
      if (command.entity.versionField !== undefined && row[command.entity.versionField] === undefined) row[command.entity.versionField] = 1
      table.push(row)
      return { affectedRows: 1 }
    }
    case "update":
    case "delete":
    case "check": {
      const table = tableOf(state, command.entity)
      const pk = command.entity.primaryKey
      const index = table.findIndex((row) => row[pk] === command.id)
      const row = index < 0 ? undefined : table[index]!
      const versionField = command.entity.versionField
      const matches = row !== undefined &&
        (command.condition === undefined || evaluatePredicate(row, command.condition)) &&
        (command.expectedVersion === undefined || (versionField !== undefined && row[versionField] === command.expectedVersion))
      if (!matches) throw new ConflictError(`The ${command.kind} of ${command.entity.name} ${String(command.id)} matched no row; the batch was rolled back.`)
      if (command.kind === "check") return { affectedRows: 0 }
      if (command.kind === "delete") table.splice(index, 1)
      else {
        const next: InMemoryRow = { ...row, ...clone({ ...command.values }) }
        if (versionField !== undefined && typeof row[versionField] === "number") next[versionField] = row[versionField] + 1
        table[index] = next
      }
      return { affectedRows: 1 }
    }
  }
}

function tableOf(state: State, entity: { namespace?: string; name: string }): InMemoryRow[] {
  const key = keyOf(entity)
  let table = state.tables.get(key)
  if (table === undefined) { table = []; state.tables.set(key, table) }
  return table
}
