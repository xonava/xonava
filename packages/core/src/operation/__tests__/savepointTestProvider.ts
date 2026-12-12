import type { InteractiveTransactionProvider, PersistenceProvider } from "../../persistence/provider"
import { savepointRollbackFailure, type SavepointProvider } from "../../persistence/savepoint"

export const savepointCapabilities = (claim: boolean) => ({
  interactiveTransactions: true as const, atomicBatch: false, returningInsert: true, readSessions: false, jsonQueries: true, exactDecimal: true, persistentConnection: true,
  execution: Object.freeze({ "transaction.interactive": { status: "proven" as const }, "transaction.savepoint": { status: claim ? "proven" as const : "unsupported" as const } }),
})

export interface FakeSavepointOptions {
  /** Declare `transaction.savepoint` as proven (default true). */
  claim?: boolean
  /** Offer `runInSavepoint` inside the transaction (default true). */
  method?: boolean
  /** `RELEASE SAVEPOINT` of the n-th savepoint (1-based) fails after its work succeeded. */
  failReleaseOf?: number
  /** The rollback of the n-th savepoint fails with core's rollback-failure error. */
  failRollbackOf?: number
  /** The repository every scoped provider hands out (default: throws, no test of the savepoint itself needs one). */
  repository?: unknown
}

/**
 * A provider whose every statement lands in `log`, whose writes (`write`) are buffered per transaction and discarded at
 * rollback, and whose savepoints really restore the buffer: a statement that is not in `log` never reached the database.
 */
export function fakeSavepointProvider(options: FakeSavepointOptions = {}) {
  const log: string[] = []
  const committed: string[] = []
  let transactions = 0
  const ios: unknown[] = []
  let savepoints = 0
  const claim = options.claim !== false
  type Scoped = PersistenceProvider & { write(value: string): void; read(): readonly string[] }
  const scopedOver = (pending: string[], tx: number): Scoped => {
    const scoped = {
      dialect: "test",
      capabilities: savepointCapabilities(claim) as InteractiveTransactionProvider["capabilities"],
      repository: (options.repository !== undefined ? () => options.repository : () => { throw new Error("unused") }) as PersistenceProvider["repository"],
      write: (value: string) => { pending.push(value); log.push(`tx${tx} write ${value}`) },
      read: () => { log.push(`tx${tx} read`); return [...pending] },
    } as Scoped & Partial<SavepointProvider>
    if (options.method !== false) {
      scoped.runInSavepoint = async (work, savepointOptions) => {
        const id = ++savepoints
        ios.push(savepointOptions?.io)
        if (savepointOptions?.io?.signal?.aborted) throw new Error("aborted before savepoint")
        const snapshot = pending.length
        log.push(`tx${tx} savepoint ${id}`)
        let result: Awaited<ReturnType<typeof work>>
        try {
          result = await work(scopedOver(pending, tx))
        } catch (error) {
          if (options.failRollbackOf === id) { log.push(`tx${tx} rollback-failed ${id}`); throw savepointRollbackFailure(error, "deadlock") }
          pending.length = snapshot
          log.push(`tx${tx} rollback to ${id}`)
          throw error
        }
        if (options.failReleaseOf === id) {
          pending.length = snapshot
          log.push(`tx${tx} release-failed ${id}`)
          throw new Error(`release ${id} failed`)
        }
        log.push(`tx${tx} release ${id}`)
        return result
      }
    }
    return scoped
  }
  const root: InteractiveTransactionProvider = {
    dialect: "test",
    capabilities: savepointCapabilities(claim) as InteractiveTransactionProvider["capabilities"],
    repository: (() => { throw new Error("unused") }) as PersistenceProvider["repository"],
    runInTransaction: async (work) => {
      const tx = ++transactions
      const pending: string[] = []
      log.push(`tx${tx} begin`)
      try {
        const result = await work(scopedOver(pending, tx))
        committed.push(...pending)
        log.push(`tx${tx} commit`)
        return result
      } catch (error) {
        log.push(`tx${tx} rollback`)
        throw error
      }
    },
  }
  return { root, log, committed, ios, transactions: () => transactions }
}

export const write = (persistence: unknown, value: string): void => (persistence as { write(value: string): void }).write(value)
export const read = (persistence: unknown): readonly string[] => (persistence as { read(): readonly string[] }).read()
