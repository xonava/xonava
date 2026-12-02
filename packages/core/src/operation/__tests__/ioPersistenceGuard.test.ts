import { describe, expect, it, vi } from "vitest"
import { CancelledError, TimeoutError } from "../../domain/errors"
import { createTenantScopedPersistenceProvider, isTenantScopedPersistenceProvider, type UnversionedEntityDescriptor, type InteractiveTransactionProvider, type PersistenceProvider, type SemanticAtomicBatchProvider, type TransactionOptions, type UnversionedRepository } from "../../persistence"
import { createExecutionDeadline } from "../deadline"
import { createOperationContext as createStrictOperationContext } from "../operationContext"
import { runOperation } from "../operationPipeline"
import { guardPersistenceIo } from "../persistenceIoGuard"

const createOperationContext: typeof createStrictOperationContext = (args) => createStrictOperationContext({ requireMutationPlan: false, ...args })

type Row = { id: string; tenantId: string }
const entity: UnversionedEntityDescriptor<Row> = { name: "rows", fields: { id: { type: "string" }, tenantId: { type: "string" } }, tenantField: "tenantId" }
const capabilities = { interactiveTransactions: true, atomicBatch: false, returningInsert: true, readSessions: false, jsonQueries: true, exactDecimal: true, persistentConnection: true } as InteractiveTransactionProvider["capabilities"]
const runtimeCapabilities = { deferredExecution: true } as never
const allow = { authorize: async () => ({ allowed: true }) }

const T0 = new Date("2030-01-01T00:00:00.000Z")

function spyRepository() {
  return {
    findById: vi.fn(async () => null),
    findOneWhere: vi.fn(async () => null),
    countUpTo: vi.fn(async () => 0),
    findMany: vi.fn(async () => ({ rows: [], page: 1, pageSize: 10 })),
    insert: vi.fn(async (data: unknown) => data as Row),
    bulkInsert: vi.fn(async (data: unknown[]) => data as Row[]),
    update: vi.fn(async () => ({ id: "1", tenantId: "t" })),
    updateOneWhere: vi.fn(async () => ({ updatedCount: 1 })),
    updateOneWhereReturning: vi.fn(async () => null),
    updateManyWhere: vi.fn(async () => 1),
    delete: vi.fn(async () => undefined),
    deleteWhere: vi.fn(async () => ({ deletedCount: 1 })),
    findByIdForUpdate: vi.fn(async () => null),
  }
}

function spyProvider(transactionOptions?: TransactionOptions[]) {
  const repository = spyRepository()
  const self: InteractiveTransactionProvider = {
    dialect: "spy",
    capabilities,
    repository: (() => repository) as unknown as PersistenceProvider["repository"],
    runInTransaction: async (work, options) => { if (options !== undefined) transactionOptions?.push(options); return work(self) },
  }
  return { provider: self, repository }
}

describe("guardPersistenceIo", () => {
  const clock = { now: () => T0 }
  const live = { signal: new AbortController().signal, deadline: createExecutionDeadline(new Date(T0.getTime() + 1_000)) }
  const expired = { deadline: createExecutionDeadline(new Date(T0.getTime() - 1)) }
  const abortedSignal = (): AbortSignal => { const controller = new AbortController(); controller.abort(); return controller.signal }

  // Every repository method with the arguments a caller supplies, so the declared slot is checked method by method.
  const calls: [string, (repo: Record<string, (...args: unknown[]) => Promise<unknown>>) => Promise<unknown>][] = [
    ["findById", (repo) => repo.findById!("1")],
    ["findOneWhere", (repo) => repo.findOneWhere!({})],
    ["countUpTo", (repo) => repo.countUpTo!(undefined, 3)],
    ["findMany", (repo) => repo.findMany!()],
    ["insert", (repo) => repo.insert!({ id: "1" })],
    ["bulkInsert", (repo) => repo.bulkInsert!([{ id: "1" }])],
    ["update", (repo) => repo.update!("1", {})],
    ["updateOneWhere", (repo) => repo.updateOneWhere!({}, {})],
    ["updateOneWhereReturning", (repo) => repo.updateOneWhereReturning!({}, {})],
    ["updateManyWhere", (repo) => repo.updateManyWhere!({}, {})],
    ["delete", (repo) => repo.delete!("1")],
    ["deleteWhere", (repo) => repo.deleteWhere!({})],
    ["findByIdForUpdate", (repo) => repo.findByIdForUpdate!("1")],
  ]

  it.each(calls)("fails %s before the adapter once the deadline has passed or the signal aborted", async (method, call) => {
    for (const [io, error] of [[expired, TimeoutError], [{ signal: abortedSignal() }, CancelledError]] as const) {
      const { provider, repository } = spyProvider()
      const guarded = guardPersistenceIo(provider, { clock, io })
      await expect(call(guarded.repository(entity) as never)).rejects.toBeInstanceOf(error)
      expect(repository[method as keyof typeof repository]).not.toHaveBeenCalled()
    }
  })

  it.each(calls)("passes the bound io to %s as its trailing argument while the run is live", async (method, call) => {
    const { provider, repository } = spyProvider()
    await call(guardPersistenceIo(provider, { clock, io: live }).repository(entity) as never)
    const mock = repository[method as keyof typeof repository] as ReturnType<typeof vi.fn>
    expect(mock).toHaveBeenCalledTimes(1)
    expect(mock.mock.calls[0]!.at(-1)).toEqual(live)
  })

  it("returns the provider itself when there is nothing to bind, and repeats no work for a provider it already guards", () => {
    const { provider } = spyProvider()
    expect(guardPersistenceIo(provider, { clock })).toBe(provider)
    const guarded = guardPersistenceIo(provider, { clock, io: live })
    expect(guardPersistenceIo(guarded, { clock, io: live })).toBe(guarded)
    expect(guardPersistenceIo(guarded, { clock, io: { ...live } })).toBe(guarded)
    expect(guardPersistenceIo(guarded, { clock, io: { ...live, deadline: createExecutionDeadline(new Date(T0.getTime() + 5)) } })).not.toBe(guarded)
    expect(guardPersistenceIo(guarded, { clock, io: { signal: live.signal } })).not.toBe(guarded)
  })

  it("hands out one guarded repository per adapter repository", () => {
    const { provider } = spyProvider()
    const guarded = guardPersistenceIo(provider, { clock, io: live })
    expect(guarded.repository(entity)).toBe(guarded.repository(entity))
  })

  it("refuses to open a transaction past the deadline, and hands the callback a guarded provider otherwise", async () => {
    const options: TransactionOptions[] = []
    const { provider, repository } = spyProvider(options)
    const work = vi.fn(async (scoped: PersistenceProvider) => { await scoped.repository(entity).findById("1"); return "done" })
    await expect(guardPersistenceIo(provider, { clock, io: expired }).runInTransaction(work)).rejects.toBeInstanceOf(TimeoutError)
    await expect(guardPersistenceIo(provider, { clock, io: { signal: abortedSignal() } }).runInTransaction(work, { io: live })).rejects.toBeInstanceOf(CancelledError)
    expect(work).not.toHaveBeenCalled()
    expect(options).toEqual([])
    await expect(guardPersistenceIo(provider, { clock, io: live }).runInTransaction(work, { isolationLevel: "serializable" })).resolves.toBe("done")
    expect(options).toEqual([{ isolationLevel: "serializable", io: live }])
    expect(repository.findById).toHaveBeenCalledWith("1", live)
  })

  it("fails a repository call made inside the transaction once the run is cancelled mid-transaction", async () => {
    const controller = new AbortController()
    const { provider, repository } = spyProvider()
    const guarded = guardPersistenceIo(provider, { clock, io: { signal: controller.signal } })
    await expect(guarded.runInTransaction(async (scoped) => {
      await scoped.repository(entity).findById("1")
      controller.abort()
      await scoped.repository(entity).findById("2")
    })).rejects.toBeInstanceOf(CancelledError)
    expect(repository.findById).toHaveBeenCalledTimes(1)
  })

  it("keeps a tenant-scoped provider tenant-scoped, and a plain provider plain", () => {
    const { provider } = spyProvider()
    const tenant = createTenantScopedPersistenceProvider(provider, "t")
    expect(isTenantScopedPersistenceProvider(guardPersistenceIo(tenant, { clock, io: live }))).toBe(true)
    expect(isTenantScopedPersistenceProvider(guardPersistenceIo(provider, { clock, io: live }))).toBe(false)
  })

  it("scopes tenant reads and forwards io through the tenant wrapper to the adapter", async () => {
    const { provider, repository } = spyProvider()
    const tenant = createTenantScopedPersistenceProvider(provider, "t")
    repository.findOneWhere.mockResolvedValueOnce({ id: "1", tenantId: "t" } as never)
    await guardPersistenceIo(tenant, { clock, io: live }).repository(entity).findById("1")
    expect(repository.findOneWhere).toHaveBeenCalledWith(expect.anything(), live)
  })

  describe("atomic-batch execution methods", () => {
    const batchProvider = () => {
      const executeAtomicBatch = vi.fn(async () => [])
      const executeSemanticAtomicBatch = vi.fn(async () => [])
      const provider = {
        dialect: "spy",
        capabilities: { atomicBatch: true, semanticAtomicBatch: true, interactiveTransactions: true },
        repository: () => { throw new Error("not used") },
        executeAtomicBatch,
        executeSemanticAtomicBatch,
      } as unknown as PersistenceProvider & SemanticAtomicBatchProvider
      return { provider, executeAtomicBatch, executeSemanticAtomicBatch }
    }
    const batchCalls: [string, (provider: PersistenceProvider & SemanticAtomicBatchProvider, io?: unknown) => Promise<unknown>][] = [
      ["executeAtomicBatch", (provider, io) => (provider as unknown as { executeAtomicBatch: (plan: unknown, io?: unknown) => Promise<unknown> }).executeAtomicBatch({ items: [] }, io)],
      ["executeSemanticAtomicBatch", (provider, io) => provider.executeSemanticAtomicBatch([], io as never)],
    ]

    it.each(batchCalls)("fails %s before the adapter once the deadline has passed or the signal aborted, bound or per call", async (_method, call) => {
      for (const io of [expired, { signal: abortedSignal() }]) {
        const { provider, executeAtomicBatch, executeSemanticAtomicBatch } = batchProvider()
        const guarded = guardPersistenceIo(provider, { clock, io })
        await expect(call(guarded, undefined)).rejects.toBeInstanceOf(io === expired ? TimeoutError : CancelledError)
        expect(executeAtomicBatch).not.toHaveBeenCalled()
        expect(executeSemanticAtomicBatch).not.toHaveBeenCalled()
      }
      for (const perCall of [expired, { signal: abortedSignal() }]) {
        const { provider, executeAtomicBatch, executeSemanticAtomicBatch } = batchProvider()
        const guarded = guardPersistenceIo(provider, { clock, io: live })
        await expect(call(guarded, perCall)).rejects.toBeInstanceOf(perCall === expired ? TimeoutError : CancelledError)
        expect(executeAtomicBatch).not.toHaveBeenCalled()
        expect(executeSemanticAtomicBatch).not.toHaveBeenCalled()
      }
    })

    it.each(batchCalls)("passes the merged io to %s at its trailing position while the run is live", async (_method, call) => {
      const { provider, executeAtomicBatch, executeSemanticAtomicBatch } = batchProvider()
      await call(guardPersistenceIo(provider, { clock, io: live }), undefined)
      const spy = (executeAtomicBatch.mock.calls.length > 0 ? executeAtomicBatch : executeSemanticAtomicBatch) as ReturnType<typeof vi.fn>
      expect(spy.mock.calls[0]!.at(-1)).toEqual(live)
    })

    it("forwards io through the tenant-scoped wrapper only when it is given", async () => {
      const { provider, executeSemanticAtomicBatch } = batchProvider()
      const tenant = createTenantScopedPersistenceProvider(provider, "t") as unknown as SemanticAtomicBatchProvider
      await tenant.executeSemanticAtomicBatch([])
      expect(executeSemanticAtomicBatch.mock.calls[0]).toHaveLength(1)
      await tenant.executeSemanticAtomicBatch([], live)
      expect(executeSemanticAtomicBatch.mock.calls[1]!.at(-1)).toEqual(live)
    })
  })

  it("passes every other provider member through", () => {
    const { provider } = spyProvider()
    const guarded = guardPersistenceIo(provider, { clock, io: live })
    expect(guarded.dialect).toBe("spy")
    expect(guarded.capabilities).toBe(capabilities)
  })
})

describe("operations through the persistence guard", () => {
  function environment(args: { provider: PersistenceProvider; now: () => Date; deadline?: ReturnType<typeof createExecutionDeadline>; signal?: AbortSignal }) {
    return createOperationContext({
      persistence: args.provider, runtimeCapabilities, clock: { now: args.now }, idGenerator: () => "op",
      ...(args.deadline !== undefined ? { deadline: args.deadline } : {}), ...(args.signal !== undefined ? { signal: args.signal } : {}),
    })
  }
  const read = (execute: (repo: UnversionedRepository<Row>) => Promise<unknown>) => ({
    key: "rows.write", kind: "mutation" as const, idempotency: { mode: "forbidden" as const }, authorization: allow, atomicity: { kind: "standard" as const, mode: "required" as const },
    execute: async ({ operation }: { operation: { persistence: PersistenceProvider } }) => execute(operation.persistence.repository(entity) as unknown as UnversionedRepository<Row>),
  })

  it("makes no persistence call at all when the deadline expired before the operation started", async () => {
    const options: TransactionOptions[] = []
    const { provider, repository } = spyProvider(options)
    const deadline = createExecutionDeadline(new Date(T0.getTime() - 1))
    await expect(runOperation({ operation: environment({ provider, now: () => T0, deadline }), definition: read((repo) => repo.findById("1")), input: {} })).rejects.toBeInstanceOf(TimeoutError)
    expect(options).toEqual([])
    for (const method of Object.values(repository)) expect(method).not.toHaveBeenCalled()
  })

  it("makes no persistence call when the signal was already aborted", async () => {
    const options: TransactionOptions[] = []
    const { provider, repository } = spyProvider(options)
    const controller = new AbortController()
    controller.abort()
    await expect(runOperation({ operation: environment({ provider, now: () => T0, signal: controller.signal }), definition: read((repo) => repo.findById("1")), input: {} })).rejects.toBeInstanceOf(CancelledError)
    expect(options).toEqual([])
    for (const method of Object.values(repository)) expect(method).not.toHaveBeenCalled()
  })

  it("stops the operation's own repository calls the moment its deadline passes, without waiting for the pipeline's next check", async () => {
    let now = T0.getTime()
    const { provider, repository } = spyProvider()
    const deadline = createExecutionDeadline(new Date(T0.getTime() + 1_000))
    await expect(runOperation({
      operation: environment({ provider, now: () => new Date(now), deadline }),
      definition: read(async (repo) => {
        await repo.findById("first")
        now += 1_000
        await repo.findById("second")
        return "unreachable"
      }),
      input: {},
    })).rejects.toBeInstanceOf(TimeoutError)
    expect(repository.findById).toHaveBeenCalledTimes(1)
    expect(repository.findById).toHaveBeenCalledWith("first", expect.objectContaining({ signal: expect.any(AbortSignal), deadline }))
  })

  it("stops the operation's own repository calls the moment its signal aborts", async () => {
    const controller = new AbortController()
    const { provider, repository } = spyProvider()
    await expect(runOperation({
      operation: environment({ provider, now: () => T0, signal: controller.signal }),
      definition: read(async (repo) => {
        await repo.findMany()
        controller.abort()
        await repo.findMany()
        return "unreachable"
      }),
      input: {},
    })).rejects.toBeInstanceOf(CancelledError)
    expect(repository.findMany).toHaveBeenCalledTimes(1)
  })

  it("opens its transaction with the run's signal and deadline as io", async () => {
    const options: TransactionOptions[] = []
    const { provider } = spyProvider(options)
    const deadline = createExecutionDeadline(new Date(T0.getTime() + 1_000))
    await runOperation({ operation: environment({ provider, now: () => T0, deadline }), definition: read(async () => "ok"), input: {} })
    expect(options).toHaveLength(1)
    expect(options[0]!.io).toEqual({ signal: expect.any(AbortSignal), deadline })
  })
})
