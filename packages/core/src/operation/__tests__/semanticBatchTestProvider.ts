import { ConflictError } from "../../domain/errors"
import { evaluatePredicate } from "../../domain/evaluatePredicate"
import { normalizeAtomicBatchCommand, type AtomicBatchCommand, type AtomicBatchCommandResult, type SemanticAtomicBatchProvider } from "../../persistence/atomicBatchCommands"

export type Row = Record<string, unknown>

/**
 * A small all-or-nothing semantic batch provider for core tests. It records the exact commands it received, applies
 * them to a copy of its rows and publishes the copy only if every command matched. (The reference implementation
 * adapters are tested against lives in @xonava/testing; core cannot depend on that package.)
 */
export function createSemanticTestProvider(initial: Record<string, Row[]> = {}): SemanticAtomicBatchProvider & {
  tables: Record<string, Row[]>
  received: AtomicBatchCommand[][]
} {
  const state = { tables: structuredClone(initial) as Record<string, Row[]>, received: [] as AtomicBatchCommand[][] }
  return {
    dialect: "test",
    capabilities: { interactiveTransactions: false, atomicBatch: false, semanticAtomicBatch: true, returningInsert: false, readSessions: false, jsonQueries: false, exactDecimal: false, persistentConnection: false },
    repository: () => { throw new Error("unused") },
    get tables() { return state.tables },
    received: state.received,
    async executeSemanticAtomicBatch(items) {
      const commands = items.map((item) => normalizeAtomicBatchCommand(item))
      state.received.push(commands as AtomicBatchCommand[])
      const draft = structuredClone(state.tables)
      const results: AtomicBatchCommandResult[] = commands.map((command) => {
        if (command.kind === "insert") {
          (draft[command.entity.name] ??= []).push(structuredClone({ ...command.values }))
          return { kind: command.kind, result: { affectedRows: 1 } }
        }
        if (command.kind === "update" || command.kind === "delete" || command.kind === "check") {
          const table = draft[command.entity.name] ??= []
          const index = table.findIndex((row) => row[command.entity.primaryKey] === command.id)
          const row = table[index]
          if (!row || (command.condition && !evaluatePredicate(row, command.condition)) ||
            (command.expectedVersion !== undefined && row[command.entity.versionField!] !== command.expectedVersion)) {
            throw new ConflictError("batch condition did not match")
          }
          if (command.kind === "check") return { kind: command.kind, result: { affectedRows: 0 } }
          if (command.kind === "delete") table.splice(index, 1)
          else table[index] = { ...row, ...structuredClone({ ...command.values }) }
          return { kind: command.kind, result: { affectedRows: 1 } }
        }
        return { kind: command.kind, result: { applied: true } }
      })
      state.tables = draft
      return results
    },
  }
}
