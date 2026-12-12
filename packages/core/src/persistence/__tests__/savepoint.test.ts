import { describe, expect, it } from "vitest"
import { PersistenceError } from "../../domain"
import { guardPersistenceIo } from "../../operation/persistenceIoGuard"
import { fakeSavepointProvider } from "../../operation/__tests__/savepointTestProvider"
import { createTenantScopedPersistenceProvider, isTenantScopedPersistenceProvider, type PersistenceProvider } from "../index"
import { declaresSavepoints, isSavepointRollbackFailure, savepointRollbackFailure, supportsSavepoints } from "../savepoint"

const inTransaction = async (options: Parameters<typeof fakeSavepointProvider>[0] = {}): Promise<{ root: PersistenceProvider; scoped: PersistenceProvider }> => {
  const { root } = fakeSavepointProvider(options)
  let scoped!: PersistenceProvider
  await root.runInTransaction(async (provider) => { scoped = provider })
  return { root, scoped }
}

describe("savepoint capability", () => {
  it("is proven only by the declaration together with the method", async () => {
    const full = await inTransaction()
    expect(declaresSavepoints(full.root)).toBe(true)
    expect(supportsSavepoints(full.scoped)).toBe(true)
    // The root provider is outside a transaction: it declares the capability but offers no savepoint.
    expect(supportsSavepoints(full.root)).toBe(false)
    const noClaim = await inTransaction({ claim: false })
    expect(declaresSavepoints(noClaim.root)).toBe(false)
    expect(supportsSavepoints(noClaim.scoped)).toBe(false)
    const noMethod = await inTransaction({ method: false })
    expect(declaresSavepoints(noMethod.root)).toBe(true)
    expect(supportsSavepoints(noMethod.scoped)).toBe(false)
  })

  it("is not satisfied by a status other than proven", () => {
    const provider = { dialect: "x", capabilities: { interactiveTransactions: true, execution: { "transaction.savepoint": { status: "experimental" } } }, repository: () => undefined, runInSavepoint: async () => undefined } as unknown as PersistenceProvider
    expect(supportsSavepoints(provider)).toBe(false)
    expect(declaresSavepoints(provider)).toBe(false)
    expect(declaresSavepoints({ ...provider, capabilities: { interactiveTransactions: false, execution: { "transaction.savepoint": { status: "proven" } } } } as unknown as PersistenceProvider)).toBe(false)
  })
})

describe("savepointRollbackFailure", () => {
  it("is a PersistenceError carrying the classification, registered by core only", () => {
    const cause = new Error("driver")
    const error = savepointRollbackFailure(cause, "deadlock")
    expect(error).toBeInstanceOf(PersistenceError)
    expect(error.classification).toBe("deadlock")
    expect(error.cause).toBe(cause)
    expect(isSavepointRollbackFailure(error)).toBe(true)
    expect(savepointRollbackFailure(undefined).classification).toBe("unknown")
    expect(savepointRollbackFailure(undefined)).not.toHaveProperty("cause", expect.anything())
    // A look-alike, a spread copy, a clone and a cast are not registered.
    expect(isSavepointRollbackFailure(new PersistenceError(error.message, undefined, "deadlock"))).toBe(false)
    expect(isSavepointRollbackFailure(Object.assign(Object.create(Object.getPrototypeOf(error)), error))).toBe(false)
    expect(isSavepointRollbackFailure({ ...error })).toBe(false)
    expect(isSavepointRollbackFailure(structuredClone({ message: error.message }))).toBe(false)
    expect(isSavepointRollbackFailure(null)).toBe(false)
    expect(isSavepointRollbackFailure("error")).toBe(false)
  })
})

describe("tenant scope and deadline guard on a savepoint provider", () => {
  it("hands a tenant-scoped transaction's savepoint a provider attenuated to the same tenant", async () => {
    const { scoped } = await inTransaction()
    const tenant = createTenantScopedPersistenceProvider(scoped, "tenant-1")
    expect(supportsSavepoints(tenant)).toBe(true)
    let inside: PersistenceProvider | undefined
    await (tenant as unknown as { runInSavepoint(work: (p: PersistenceProvider) => Promise<void>): Promise<void> }).runInSavepoint(async (provider) => { inside = provider })
    expect(isTenantScopedPersistenceProvider(inside!)).toBe(true)
    expect((inside as { tenantId?: string }).tenantId).toBe("tenant-1")
    expect(supportsSavepoints(inside!)).toBe(true)
  })

  it("does not invent a savepoint for a tenant-scoped provider whose base has none", async () => {
    const { scoped } = await inTransaction({ method: false })
    expect(typeof (createTenantScopedPersistenceProvider(scoped, "tenant-1") as unknown as { runInSavepoint?: unknown }).runInSavepoint).toBe("undefined")
  })

  it("is hidden by the deadline guard that user code sees", async () => {
    const { scoped } = await inTransaction()
    const guarded = guardPersistenceIo(scoped, { clock: { now: () => new Date() }, io: { signal: new AbortController().signal } })
    expect(typeof (guarded as unknown as { runInSavepoint?: unknown }).runInSavepoint).toBe("undefined")
    expect(Object.getOwnPropertyDescriptor(guarded, "runInSavepoint")?.value).toBeUndefined()
    expect(supportsSavepoints(guarded)).toBe(false)
  })
})

describe("savepoint capability edge cases", () => {
  const withExecution = (execution: unknown, interactiveTransactions = true) => ({ dialect: "x", capabilities: { interactiveTransactions, ...(execution === undefined ? {} : { execution }) }, repository: () => undefined, runInSavepoint: async () => undefined }) as unknown as PersistenceProvider
  it("fails closed when the execution matrix or the claim is missing", () => {
    expect(supportsSavepoints(withExecution(undefined))).toBe(false)
    expect(declaresSavepoints(withExecution(undefined))).toBe(false)
    expect(supportsSavepoints(withExecution({}))).toBe(false)
    expect(declaresSavepoints(withExecution({}))).toBe(false)
    expect(declaresSavepoints(withExecution({ "transaction.savepoint": { status: "proven" } }))).toBe(true)
    expect(supportsSavepoints(withExecution({ "transaction.savepoint": { status: "proven" } }))).toBe(true)
  })

  it("requires the method to be a function", () => {
    const provider = withExecution({ "transaction.savepoint": { status: "proven" } }) as unknown as { runInSavepoint: unknown }
    provider.runInSavepoint = "not a function"
    expect(supportsSavepoints(provider as unknown as PersistenceProvider)).toBe(false)
  })

  it("keeps the cause hidden, read-only and out of enumeration, and says what failed", () => {
    const cause = new Error("driver")
    const error = savepointRollbackFailure(cause)
    expect(error.message).toMatch(/could not be rolled back/)
    const descriptor = Object.getOwnPropertyDescriptor(error, "cause")!
    expect(descriptor).toMatchObject({ enumerable: false, writable: false, configurable: false })
    expect(Object.keys(error)).not.toContain("cause")
    expect(isSavepointRollbackFailure(undefined)).toBe(false)
    expect(isSavepointRollbackFailure(0)).toBe(false)
    expect(isSavepointRollbackFailure({})).toBe(false)
    expect(isSavepointRollbackFailure([])).toBe(false)
    expect(isSavepointRollbackFailure(() => undefined)).toBe(false)
  })
})
