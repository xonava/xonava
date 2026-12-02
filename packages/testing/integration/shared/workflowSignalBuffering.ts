import { expect, it } from "vitest"
import { workflowFence } from "../../src/fence-fixtures"
import { applyWorkflowStep, cancelWorkflow, scheduleWorkflowRetry, type WorkflowInstance, type WorkflowStore } from "@xonava/core/workflow"
import type { ExecutionScope } from "@xonava/core/domain"
import { createRng, hashSeed, scaledRuns } from "../../../core/src/__tests__/differential/harness.js"
import { signalKey, signalLedgerViolations } from "../../../core/src/__tests__/differential/workflowFixtures.js"

/**
 * Buffered workflow signals on a real database (docs/spec/workflow.md, "Signals"): a receipt delivered before the
 * instance reaches its wait is kept and consumed, oldest first, by the next wait for that name, atomically with the
 * wait's fenced commit; each receipt is consumed at most once; terminal instances store nothing. The race tests issue a
 * delivery and the fenced commit of a wait on separate connections and check the ledger invariants from the rows.
 */

export interface DbReceipt {
  readonly id: string
  readonly instanceId: string
  readonly name: string
  readonly seq: number
  readonly consumed: boolean
  readonly consumedRevision: number | null
}

export interface SignalBufferingHarness {
  readonly store: WorkflowStore
  /** Race iterations at scale 1 (default 60). */
  readonly raceRuns?: number
  /** Lapses the lease of this instance by rewriting its lease column (the claim token and revision stay as they are). */
  expireLease(instanceId: string): Promise<void>
  /** The receipts of these instances in delivery (seq) order, read straight from the database. */
  receipts(instanceIds: readonly string[]): Promise<DbReceipt[]>
}

const scope = { kind: "tenant", tenantId: "t1" } as const
/** Race iterations that are ordered instead: one where the delivery wins and one where the commit does. */
const ORDERED_ITERATIONS = 2

export async function startInstance(store: WorkflowStore, id: string, executionScope: ExecutionScope = scope): Promise<void> {
  await store.start({ id, workflowType: "signals", workflowVersion: 1, executionScope, initialStep: "approve", variables: {} })
}

/** Claims the instance (and, harmlessly, any other due ones) and returns its claim with the fence for it. */
export async function claim(store: WorkflowStore, id: string, workerId = "signals") {
  const claims = await store.claimDue({ workerId, limit: 1000, leaseDurationMs: 60_000 })
  const found = claims.find((entry) => entry.instance.id === id)
  expect(found, `claim ${id}`).toBeDefined()
  return { claim: found!, fence: { instanceId: id, fence: workflowFence(id, workerId, found!.fence.token), revision: found!.instance.revision } }
}

const waitFor = (instance: WorkflowInstance, signal: string): WorkflowInstance => applyWorkflowStep(instance, { kind: "wait", signal }, new Date())
let counter = 0
const signalId = (prefix: string, label: string): string => `${prefix}-${label}-${++counter}`

export async function ledgerViolations(harness: SignalBufferingHarness, instanceIds: readonly string[]): Promise<string[]> {
  const receipts = await harness.receipts(instanceIds)
  const rows: WorkflowInstance[] = []
  for (const id of instanceIds) { const row = await harness.store.get(id); if (row) rows.push(row) }
  return signalLedgerViolations({ receipts, consumed: new Set(receipts.filter((receipt) => receipt.consumed).map(signalKey)), rows })
}

/** Registers the tests; `open` is called once per test file, lazily. */
export function registerWorkflowSignalBufferingTests(getHarness: () => SignalBufferingHarness, prefix: string): void {
  it("consumes a signal delivered before the wait at the wait's commit and records it as the resume receipt", async () => {
    const { store } = getHarness()
    const id = `${prefix}-early`
    await startInstance(store, id)
    const { claim: running, fence } = await claim(store, id)
    // The signal arrives while the step is still running: stored pending, nothing else changes (the running claim stays valid).
    expect(await store.deliverSignal({ id: `${id}-sig`, instanceId: id, name: "go", payload: { n: 1 } })).toEqual({ delivered: true, duplicate: false })
    const during = await store.get(id)
    expect(during).toMatchObject({ status: "pending", revision: running.instance.revision, leaseOwner: "signals", claimToken: fence.fence.token })
    expect(await store.assertLease(fence)).toBe(true)

    expect(await store.commit(fence, waitFor(running.instance, "go"))).toBe(true)
    const resumed = await store.get(id)
    expect(resumed).toMatchObject({ status: "pending", waitingSignal: "go", resumeSignalId: `${id}-sig`, stepAttempt: 0, wakeAt: null, leaseOwner: null, claimToken: null, leaseExpiresAt: null, revision: fence.revision + 1 })
    expect(await store.getSignalById!(id, `${id}-sig`)).toMatchObject({ id: `${id}-sig`, instanceId: id, name: "go", payload: { n: 1 } })
    expect(await getHarness().receipts([id])).toMatchObject([{ id: `${id}-sig`, consumed: true, consumedRevision: fence.revision + 1 }])

    // The resumed step is claimed with the same receipt id; its attempt counter starts at the claim.
    const again = await claim(store, id, "signals-2")
    expect(again.claim.instance).toMatchObject({ resumeSignalId: `${id}-sig`, stepAttempt: 1 })
    expect(await ledgerViolations(getHarness(), [id])).toEqual([])
  })

  it("consumes several early signals first-in-first-out across successive waits and keeps later ones pending", async () => {
    const harness = getHarness()
    const { store } = harness
    const id = `${prefix}-fifo`
    await startInstance(store, id)
    let current = await claim(store, id)
    for (const n of [1, 2, 3]) expect(await store.deliverSignal({ id: `${id}-s${n}`, instanceId: id, name: "go", payload: { n } })).toEqual({ delivered: true, duplicate: false })
    for (const n of [1, 2, 3]) {
      expect(await store.commit(current.fence, waitFor(current.claim.instance, "go"))).toBe(true)
      expect(await store.get(id)).toMatchObject({ status: "pending", resumeSignalId: `${id}-s${n}` })
      expect((await harness.receipts([id])).filter((receipt) => receipt.consumed).map((receipt) => receipt.id)).toEqual([1, 2, 3].slice(0, n).map((k) => `${id}-s${k}`))
      current = await claim(store, id, `signals-${n}`)
    }
    // All three are consumed: the fourth wait parks the instance, and the latest-by-name lookup still sees the newest receipt.
    expect(await store.commit(current.fence, waitFor(current.claim.instance, "go"))).toBe(true)
    expect(await store.get(id)).toMatchObject({ status: "waiting", waitingSignal: "go", resumeSignalId: null })
    expect(await store.getSignal!(id, "go")).toMatchObject({ id: `${id}-s3`, payload: { n: 3 } })
    // A delivery to the parked instance wakes it with exactly that receipt.
    expect(await store.deliverSignal({ id: `${id}-s4`, instanceId: id, name: "go", payload: { n: 4 } })).toEqual({ delivered: true, duplicate: false })
    expect(await store.get(id)).toMatchObject({ status: "pending", resumeSignalId: `${id}-s4`, stepAttempt: 0 })
    expect(await store.getSignalById!(id, `${id}-s4`)).toMatchObject({ payload: { n: 4 } })
    expect(await ledgerViolations(harness, [id])).toEqual([])
  })

  it("answers duplicate ids idempotently within an instance, also after consumption, without a second consumption", async () => {
    const harness = getHarness()
    const { store } = harness
    const a = `${prefix}-dup-a`
    const b = `${prefix}-dup-b`
    await startInstance(store, a)
    await startInstance(store, b)
    const { claim: running, fence } = await claim(store, a)
    const bBefore = await store.get(b)
    expect(await store.deliverSignal({ id: `${a}-sig`, instanceId: a, name: "go", payload: {} })).toEqual({ delivered: true, duplicate: false })
    expect(await store.deliverSignal({ id: `${a}-sig`, instanceId: a, name: "go", payload: {} })).toEqual({ delivered: false, duplicate: true })
    expect(await store.commit(fence, waitFor(running.instance, "go"))).toBe(true)
    const consumed = await store.get(a)
    expect(await store.deliverSignal({ id: `${a}-sig`, instanceId: a, name: "go", payload: {} })).toEqual({ delivered: false, duplicate: true })
    expect(await store.deliverSignal({ id: `${a}-sig`, instanceId: a, name: "go", payload: {}, dedupe: "instance" })).toEqual({ delivered: false, duplicate: true })
    expect(await store.get(a)).toEqual(consumed)
    expect(await store.get(b)).toEqual(bBefore)
    expect((await harness.receipts([a, b])).map((receipt) => [receipt.id, receipt.consumed])).toEqual([[`${a}-sig`, true]])
    // Two concurrent deliveries of one id: exactly one stores it.
    const results = await Promise.all([store.deliverSignal({ id: `${b}-sig`, instanceId: b, name: "go", payload: {} }), store.deliverSignal({ id: `${b}-sig`, instanceId: b, name: "go", payload: {} })])
    expect(results.filter((result) => result.delivered)).toEqual([{ delivered: true, duplicate: false }])
    expect(results.filter((result) => !result.delivered)).toEqual([{ delivered: false, duplicate: true }])
    expect(await ledgerViolations(harness, [a, b])).toEqual([])
  })

  it("keys a receipt by (instance, id): the same id on two instances, and in two tenants, is two receipts, each consumed by its own wait", async () => {
    const harness = getHarness()
    const { store } = harness
    const a = `${prefix}-scope-a`
    const b = `${prefix}-scope-b`
    const other = `${prefix}-scope-other-tenant`
    await startInstance(store, a)
    await startInstance(store, b)
    await startInstance(store, other, { kind: "tenant", tenantId: `${prefix}-t2` })
    const shared = `${prefix}-scope-shared`
    expect(await store.deliverSignal({ id: shared, instanceId: a, name: "go", payload: { to: "a" } })).toEqual({ delivered: true, duplicate: false })
    expect(await store.deliverSignal({ id: shared, instanceId: b, name: "go", payload: { to: "b" } })).toEqual({ delivered: true, duplicate: false })
    expect(await store.deliverSignal({ id: shared, instanceId: other, name: "go", payload: { to: "other" } })).toEqual({ delivered: true, duplicate: false })
    // Each is still deduplicated on its own instance.
    for (const id of [a, b, other]) expect(await store.deliverSignal({ id: shared, instanceId: id, name: "go", payload: {} })).toEqual({ delivered: false, duplicate: true })
    expect((await harness.receipts([a, b, other])).map((receipt) => [receipt.id, receipt.instanceId, receipt.consumed])).toEqual([[shared, a, false], [shared, b, false], [shared, other, false]])
    expect(await store.getSignalById!(a, shared)).toMatchObject({ instanceId: a, payload: { to: "a" } })
    expect(await store.getSignalById!(b, shared)).toMatchObject({ instanceId: b, payload: { to: "b" } })
    expect(await store.getSignalById!(other, shared)).toMatchObject({ instanceId: other, payload: { to: "other" } })
    // Each instance's wait consumes its own receipt (the consuming statements address one row, not "the row with this id").
    const claims = await store.claimDue({ workerId: `${prefix}-scope`, limit: 1000, leaseDurationMs: 60_000 })
    for (const id of [a, b, other]) {
      const running = claims.find((entry) => entry.instance.id === id)!
      expect(running, `claim ${id}`).toBeDefined()
      const fence = { instanceId: id, fence: workflowFence(id, `${prefix}-scope`, running.fence.token), revision: running.instance.revision }
      expect(await store.commit(fence, waitFor(running.instance, "go"))).toBe(true)
      expect(await store.get(id)).toMatchObject({ status: "pending", resumeSignalId: shared })
    }
    expect((await harness.receipts([a, b, other])).map((receipt) => [receipt.instanceId, receipt.consumed])).toEqual([[a, true], [b, true], [other, true]])
    expect(await ledgerViolations(harness, [a, b, other])).toEqual([])
    // A wake-up by delivery consumes only the receipt of that instance too.
    const c = `${prefix}-scope-c`
    const d = `${prefix}-scope-d`
    await startInstance(store, c)
    await startInstance(store, d)
    const waits = await store.claimDue({ workerId: `${prefix}-scope-wait`, limit: 1000, leaseDurationMs: 60_000 })
    for (const id of [c, d]) {
      const running = waits.find((entry) => entry.instance.id === id)!
      expect(running, `claim ${id}`).toBeDefined()
      const fence = { instanceId: id, fence: workflowFence(id, `${prefix}-scope-wait`, running.fence.token), revision: running.instance.revision }
      expect(await store.commit(fence, waitFor(running.instance, "go"))).toBe(true)
    }
    expect(await store.deliverSignal({ id: shared, instanceId: c, name: "go", payload: {} })).toEqual({ delivered: true, duplicate: false })
    expect(await store.get(c)).toMatchObject({ status: "pending", resumeSignalId: shared })
    expect(await store.get(d)).toMatchObject({ status: "waiting" })
    expect(await store.deliverSignal({ id: shared, instanceId: d, name: "go", payload: {} })).toEqual({ delivered: true, duplicate: false })
    expect(await store.get(d)).toMatchObject({ status: "pending", resumeSignalId: shared })
    expect(await ledgerViolations(harness, [c, d])).toEqual([])
  })

  it('dedupe: "global" (explicit opt-in) drops an id already stored for any instance or tenant, including under concurrency', async () => {
    const harness = getHarness()
    const { store } = harness
    const a = `${prefix}-global-a`
    const b = `${prefix}-global-b`
    const other = `${prefix}-global-other-tenant`
    await startInstance(store, a)
    await startInstance(store, b)
    await startInstance(store, other, { kind: "tenant", tenantId: `${prefix}-t3` })
    const shared = `${prefix}-global-shared`
    expect(await store.deliverSignal({ id: shared, instanceId: a, name: "go", payload: {}, dedupe: "global" })).toEqual({ delivered: true, duplicate: false })
    expect(await store.deliverSignal({ id: shared, instanceId: b, name: "go", payload: {}, dedupe: "global" })).toEqual({ delivered: false, duplicate: true })
    expect(await store.deliverSignal({ id: shared, instanceId: other, name: "go", payload: {}, dedupe: "global" })).toEqual({ delivered: false, duplicate: true })
    expect(await store.deliverSignal({ id: shared, instanceId: a, name: "go", payload: {}, dedupe: "global" })).toEqual({ delivered: false, duplicate: true })
    expect((await harness.receipts([a, b, other])).map((receipt) => [receipt.id, receipt.instanceId])).toEqual([[shared, a]])
    // The opt-in is per delivery: without it the same id is accepted by the other instance.
    expect(await store.deliverSignal({ id: shared, instanceId: b, name: "go", payload: {} })).toEqual({ delivered: true, duplicate: false })
    // An unknown instance is not a duplicate; a terminal one with a stored id is.
    expect(await store.deliverSignal({ id: shared, instanceId: `${prefix}-global-ghost`, name: "go", payload: {}, dedupe: "global" })).toEqual({ delivered: false, duplicate: false })
    // Concurrent global deliveries of one new id to different instances: exactly one stores it.
    const raced = `${prefix}-global-raced`
    const results = await Promise.all([a, b, other].map((instanceId) => store.deliverSignal({ id: raced, instanceId, name: "go", payload: {}, dedupe: "global" })))
    expect(results.filter((result) => result.delivered)).toHaveLength(1)
    expect(results.filter((result) => result.duplicate)).toHaveLength(2)
    expect((await harness.receipts([a, b, other])).filter((receipt) => receipt.id === raced)).toHaveLength(1)
    await expect(store.deliverSignal({ id: `${prefix}-global-bad`, instanceId: a, name: "go", payload: {}, dedupe: "everywhere" as never })).rejects.toThrow('Workflow signal dedupe must be "instance" or "global"')
    expect(await ledgerViolations(harness, [a, b, other])).toEqual([])
  })

  it("keeps receipts of other names pending until a wait for that name, and does not wake a sleep or a retry backoff", async () => {
    const harness = getHarness()
    const { store } = harness
    const id = `${prefix}-names`
    await startInstance(store, id)
    const first = await claim(store, id)
    expect(await store.deliverSignal({ id: `${id}-other`, instanceId: id, name: "other", payload: {} })).toMatchObject({ delivered: true })
    expect(await store.commit(first.fence, waitFor(first.claim.instance, "go"))).toBe(true)
    expect(await store.get(id)).toMatchObject({ status: "waiting", waitingSignal: "go", resumeSignalId: null })
    expect((await harness.receipts([id]))[0]).toMatchObject({ id: `${id}-other`, consumed: false })
    // A different name delivered to the waiting instance neither wakes it nor changes its revision.
    const parked = await store.get(id)
    expect(await store.deliverSignal({ id: `${id}-other-2`, instanceId: id, name: "other", payload: {} })).toMatchObject({ delivered: true })
    expect(await store.get(id)).toEqual(parked)
    // Waking by "go" and then waiting for "other" consumes the oldest "other" receipt, not the newest.
    expect(await store.deliverSignal({ id: `${id}-go`, instanceId: id, name: "go", payload: {} })).toMatchObject({ delivered: true })
    const second = await claim(store, id, "signals-2")
    expect(second.claim.instance.resumeSignalId).toBe(`${id}-go`)
    expect(await store.commit(second.fence, waitFor(second.claim.instance, "other"))).toBe(true)
    expect(await store.get(id)).toMatchObject({ status: "pending", waitingSignal: "other", resumeSignalId: `${id}-other` })
    expect((await harness.receipts([id])).map((receipt) => [receipt.id, receipt.consumed])).toEqual([[`${id}-other`, true], [`${id}-other-2`, false], [`${id}-go`, true]])
    expect(await ledgerViolations(harness, [id])).toEqual([])

    // A signal received during a retry backoff is buffered; the backoff is not cut short.
    const backoff = `${prefix}-backoff`
    await startInstance(store, backoff)
    const running = await claim(store, backoff)
    const wakeAt = new Date(Math.floor(Date.now() / 1000) * 1000 + 3_600_000)
    expect(await store.commit(running.fence, scheduleWorkflowRetry(running.claim.instance, wakeAt, new Date()))).toBe(true)
    const backingOff = await store.get(backoff)
    expect(await store.deliverSignal({ id: `${backoff}-sig`, instanceId: backoff, name: "go", payload: {} })).toMatchObject({ delivered: true })
    expect(await store.get(backoff)).toEqual(backingOff)
    expect((await harness.receipts([backoff]))[0]).toMatchObject({ consumed: false })
  })

  it("stores nothing for an unknown or terminal instance and retains pending receipts of an instance that becomes terminal", async () => {
    const harness = getHarness()
    const { store } = harness
    expect(await store.deliverSignal({ id: `${prefix}-ghost-sig`, instanceId: `${prefix}-ghost`, name: "go", payload: {} })).toEqual({ delivered: false, duplicate: false })
    expect(await harness.receipts([`${prefix}-ghost`])).toEqual([])

    // succeeded
    const done = `${prefix}-done`
    await startInstance(store, done)
    const running = await claim(store, done)
    expect(await store.commit(running.fence, applyWorkflowStep(running.claim.instance, { kind: "complete" }, new Date()))).toBe(true)
    expect(await store.get(done)).toMatchObject({ status: "succeeded" })
    expect(await store.deliverSignal({ id: `${done}-sig`, instanceId: done, name: "go", payload: {} })).toEqual({ delivered: false, duplicate: false })
    expect(await harness.receipts([done])).toEqual([])

    // cancelled: the receipt delivered earlier is retained, never consumed, and later deliveries store nothing
    const cancelled = `${prefix}-cancelled`
    await startInstance(store, cancelled)
    expect(await store.deliverSignal({ id: `${cancelled}-early`, instanceId: cancelled, name: "go", payload: {} })).toEqual({ delivered: true, duplicate: false })
    expect(await store.cancel(cancelled)).toBe(true)
    expect(await store.get(cancelled)).toMatchObject({ status: "cancelled", resumeSignalId: null })
    expect(await store.deliverSignal({ id: `${cancelled}-late`, instanceId: cancelled, name: "go", payload: {} })).toEqual({ delivered: false, duplicate: false })
    expect(await store.deliverSignal({ id: `${cancelled}-early`, instanceId: cancelled, name: "go", payload: {} })).toEqual({ delivered: false, duplicate: true })
    expect((await harness.receipts([cancelled])).map((receipt) => [receipt.id, receipt.consumed])).toEqual([[`${cancelled}-early`, false]])
    expect(await ledgerViolations(harness, [done, cancelled])).toEqual([])
  })

  it("cancel clears the resume receipt but leaves receipts untouched, and receipts delivered while compensating are buffered", async () => {
    const harness = getHarness()
    const { store } = harness
    const id = `${prefix}-cancel`
    await startInstance(store, id)
    const { claim: running, fence } = await claim(store, id)
    await store.deliverSignal({ id: `${id}-s1`, instanceId: id, name: "go", payload: {} })
    await store.deliverSignal({ id: `${id}-s2`, instanceId: id, name: "go", payload: {} })
    expect(await store.commit(fence, waitFor(running.instance, "go"))).toBe(true)
    expect(await store.get(id)).toMatchObject({ status: "pending", resumeSignalId: `${id}-s1` })
    expect(await store.cancel(id)).toBe(true)
    expect(await store.get(id)).toMatchObject({ status: "cancelled", resumeSignalId: null, waitingSignal: null })
    expect((await harness.receipts([id])).map((receipt) => [receipt.id, receipt.consumed])).toEqual([[`${id}-s1`, true], [`${id}-s2`, false]])
    expect(await store.getSignalById!(id, `${id}-s1`)).toMatchObject({ id: `${id}-s1` })

    // compensating: a cancelled instance with a compensation stack keeps running its compensations; signals are only buffered.
    const comp = `${prefix}-comp`
    await startInstance(store, comp)
    const first = await claim(store, comp)
    expect(await store.commit(first.fence, applyWorkflowStep(first.claim.instance, { kind: "next", step: "charge", compensation: "release" }, new Date()))).toBe(true)
    const second = await claim(store, comp, "signals-2")
    expect(await store.commit(second.fence, cancelWorkflow(second.claim.instance, new Date()))).toBe(true)
    const compensating = await store.get(comp)
    expect(compensating?.status).toBe("compensating")
    expect(await store.deliverSignal({ id: `${comp}-sig`, instanceId: comp, name: "go", payload: {} })).toEqual({ delivered: true, duplicate: false })
    expect(await store.get(comp)).toEqual(compensating)
    expect((await harness.receipts([comp]))[0]).toMatchObject({ id: `${comp}-sig`, consumed: false })
    expect(await ledgerViolations(harness, [id, comp])).toEqual([])
  })

  it("consumes nothing when the fenced commit of a wait is rejected", async () => {
    const harness = getHarness()
    const { store } = harness
    const id = `${prefix}-stale`
    await startInstance(store, id)
    const { claim: running, fence } = await claim(store, id)
    await store.deliverSignal({ id: `${id}-sig`, instanceId: id, name: "go", payload: {} })
    const before = await store.get(id)
    expect(await store.commit({ ...fence, fence: { ...fence.fence, token: "someone-else" } }, waitFor(running.instance, "go"))).toBe(false)
    expect(await store.commit({ ...fence, revision: fence.revision - 1 }, waitFor(running.instance, "go"))).toBe(false)
    expect(await store.get(id)).toEqual(before)
    expect((await harness.receipts([id]))[0]).toMatchObject({ consumed: false, consumedRevision: null })
    // The right fence still works afterwards.
    expect(await store.commit(fence, waitFor(running.instance, "go"))).toBe(true)
    expect(await store.get(id)).toMatchObject({ status: "pending", resumeSignalId: `${id}-sig` })
  })

  it("consumes nothing when the lease has lapsed before the commit of a wait, and the receipt feeds the next claim's wait", async () => {
    const harness = getHarness()
    const { store } = harness
    const id = `${prefix}-lapsed`
    await startInstance(store, id)
    const { claim: running, fence } = await claim(store, id)
    await store.deliverSignal({ id: `${id}-sig`, instanceId: id, name: "go", payload: {} })
    await harness.expireLease(id)
    const expired = await store.get(id)
    expect(await store.assertLease(fence)).toBe(false)
    expect(await store.commit(fence, waitFor(running.instance, "go"))).toBe(false)
    expect(await store.get(id)).toEqual(expired)
    expect((await harness.receipts([id]))[0]).toMatchObject({ id: `${id}-sig`, consumed: false, consumedRevision: null })
    // The lapsed instance is claimable again; its wait then consumes the receipt that is still pending.
    const again = await claim(store, id, "signals-2")
    expect(await store.commit(again.fence, waitFor(again.claim.instance, "go"))).toBe(true)
    expect(await store.get(id)).toMatchObject({ status: "pending", resumeSignalId: `${id}-sig` })
    expect((await harness.receipts([id]))[0]).toMatchObject({ consumed: true, consumedRevision: again.fence.revision + 1 })
    expect(await ledgerViolations(harness, [id])).toEqual([])
  })

  it("never loses a wake nor consumes a receipt twice when deliveries race the fenced commit of a wait on separate connections", async () => {
    const harness = getHarness()
    const { store } = harness
    const iterations = scaledRuns(harness.raceRuns ?? 60)
    const rng = createRng(hashSeed(`${prefix}-race`))
    // 0 ms means "issue immediately"; a small random head start for either side varies which statement reaches the database first.
    const after = (ms: number): Promise<void> => (ms === 0 ? Promise.resolve() : new Promise((resolve) => setTimeout(resolve, ms)))
    const ids: string[] = []
    // Which side consumed the oldest receipt: the wait's commit (the receipt was buffered first: final revision = fence + 1) or the
    // delivery (the instance was already parked: final revision = fence + 2). The test proves nothing unless both interleavings occurred, so the
    // first two iterations are ordered on purpose (delivery completes before the commit starts, then the other way round); only the rest race.
    let consumedByCommit = 0
    let consumedByDelivery = 0
    for (let index = 0; index < iterations + ORDERED_ITERATIONS; index++) {
      const id = `${prefix}-race-${index}`
      ids.push(id)
      await startInstance(store, id)
      const { claim: running, fence } = await claim(store, id)
      const deliveries = index % 3 === 2 ? [`${id}-a`, `${id}-b`] : [`${id}-a`]
      const commitWait = (): Promise<boolean> => store.commit(fence, waitFor(running.instance, "go"))
      const deliver = (signal: string) => store.deliverSignal({ id: signal, instanceId: id, name: "go", payload: { signal } })
      let commit: boolean
      let delivered: Array<{ delivered: boolean; duplicate: boolean }>
      if (index === 0) {
        delivered = []
        for (const signal of deliveries) delivered.push(await deliver(signal))
        commit = await commitWait()
      } else if (index === 1) {
        commit = await commitWait()
        delivered = []
        for (const signal of deliveries) delivered.push(await deliver(signal))
      } else {
        ;[commit, ...delivered] = await Promise.all([
          after(rng.int(4)).then(commitWait),
          ...deliveries.map((signal) => after(rng.int(4)).then(() => deliver(signal))),
        ])
      }
      expect(commit, `commit ${id}`).toBe(true)
      for (const result of delivered) expect(result, `delivery ${id}`).toEqual({ delivered: true, duplicate: false })
      const final = await store.get(id)
      const receipts = await harness.receipts([id])
      expect(receipts.length, id).toBe(deliveries.length)
      // No lost wake: the instance is resumed (pending), never parked on "go" while a "go" receipt is pending.
      expect(final, id).toMatchObject({ status: "pending", waitingSignal: "go", stepAttempt: 0, leaseOwner: null })
      expect(await ledgerViolations(harness, [id]), id).toEqual([])
      // Exactly one receipt consumed (the oldest by delivery order), by the transition that produced the final revision.
      expect(receipts.filter((receipt) => receipt.consumed).map((receipt) => receipt.id), id).toEqual([receipts[0]!.id])
      expect(final!.resumeSignalId, id).toBe(receipts[0]!.id)
      expect(receipts[0]!.consumedRevision, id).toBe(final!.revision)
      if (final!.revision === fence.revision + 1) consumedByCommit++
      else if (final!.revision === fence.revision + 2) consumedByDelivery++
      else expect.fail(`${id}: unexpected final revision ${final!.revision} for fence revision ${fence.revision}`)
      await store.cancel(id)
    }
    expect(consumedByCommit, "iterations where the commit consumed the buffered receipt").toBeGreaterThan(0)
    expect(consumedByDelivery, "iterations where the delivery consumed the receipt of the parked instance").toBeGreaterThan(0)
    process.stderr.write(`[${prefix}] race interleavings: commit-consumed=${consumedByCommit} delivery-consumed=${consumedByDelivery} of ${iterations + ORDERED_ITERATIONS}\n`)
    expect(await ledgerViolations(harness, ids)).toEqual([])
  }, 120_000)
}
