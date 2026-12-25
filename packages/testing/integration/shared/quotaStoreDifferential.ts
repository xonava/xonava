import { expect, it } from "vitest"
import { ConflictError } from "@xonava/core/domain"
import { quotaBucketId, quotaReceiptId, type QuotaDecision, type QuotaPort, type QuotaRequest } from "@xonava/core/quota"
import { forAllAsync, scaledRuns, type Rng } from "../../../core/src/__tests__/differential/harness.js"
import { TIMING_SCALE } from "../../../core/src/__tests__/timing.js"

type Row = Record<string, unknown>
export interface QuotaDifferentialDriver {
  /** Property-name suffix, e.g. "postgres". */
  readonly label: string
  readonly store: Required<QuotaPort>
  /** Deletes every counter and receipt. */
  reset(): Promise<void>
  /** Raw rows (`bucket`, `used`, `reset_at_ms`), read with SQL independent of the adapter. */
  windows(): Promise<Row[]>
  /** Raw rows (`receipt_key`, `released`). */
  receipts(): Promise<Row[]>
  /** The database clock in epoch milliseconds. */
  nowMs(): Promise<number>
  /** Base run count; slow transports use fewer. */
  readonly runs?: number
}

type Op =
  | { readonly k: "consume"; readonly quota: number; readonly who: number; readonly amount: number; readonly limit: number; readonly key?: number }
  | { readonly k: "release"; readonly quota: number; readonly who: number; readonly key: number }
  | { readonly k: "inspect"; readonly quota: number; readonly who: number; readonly limit: number }
  | { readonly k: "wait"; readonly ms: number }

/** The first two windows are short, so a case crosses their edges many times; the last never ends. */
const WINDOWS = [40, 150, 1e15]
const SUBJECTS = [{ scope: { kind: "tenant", tenantId: "t1" } }, { scope: { kind: "tenant", tenantId: "t1" }, principal: { id: "u1", kind: "human" } }] as const
const PROPERTY_TIMEOUT_MS = Math.ceil(300_000 * Math.max(1, scaledRuns(100) / 100) * TIMING_SCALE)

function generateOps(rng: Rng): Op[] {
  return Array.from({ length: 6 + rng.int(20) }, (): Op => {
    const quota = rng.int(WINDOWS.length), who = rng.int(SUBJECTS.length)
    const roll = rng.int(20)
    if (roll < 12) return { k: "consume", quota, who, amount: 1 + rng.int(4), limit: rng.pick([3, 5, 5, 5]), ...(rng.bool(0.6) ? { key: rng.int(4) } : {}) }
    if (roll < 15) return { k: "release", quota, who, key: rng.int(4) }
    if (roll < 17) return { k: "inspect", quota, who, limit: 5 }
    return { k: "wait", ms: rng.pick([1, 10, 30, 60]) }
  })
}

const base = (op: { quota: number; who: number; limit: number }) => ({ quotaKey: `q${op.quota}`, subject: SUBJECTS[op.who]!, limit: op.limit, windowMs: WINDOWS[op.quota]! })

/**
 * A plain model of the contract. It cannot know the database clock to the millisecond, so the clock is read before and after each call:
 * the window of an answer must be one the clock was in, and everything else follows from that window.
 */
class Model {
  readonly windows = new Map<string, { used: number; resetAt: number }>()
  readonly receipts = new Map<string, { op: string; decision: QuotaDecision; bucket: string; amount: number; released: boolean }>()

  usedIn(bucket: string, resetAt: number): number {
    const window = this.windows.get(bucket)
    if (window !== undefined && window.resetAt > resetAt) throw new Error("the window went backwards")
    return window?.resetAt === resetAt ? window.used : 0
  }
}

function expectWindow(resetAt: number, windowMs: number, before: number, after: number): void {
  expect(resetAt % windowMs, "a window ends at a multiple of its length").toBe(0)
  expect(resetAt, "the window was not over when the call began").toBeGreaterThan(before)
  expect(resetAt - windowMs, "the window had started when the call ended").toBeLessThanOrEqual(after)
}

async function runOps(driver: QuotaDifferentialDriver, ops: readonly Op[]): Promise<void> {
  await driver.reset()
  const model = new Model()
  const { store } = driver
  for (const [index, op] of ops.entries()) {
    const what = `step ${index} ${JSON.stringify(op)}`
    if (op.k === "wait") { await new Promise((resolve) => setTimeout(resolve, op.ms)); continue }
    const before = await driver.nowMs()
    if (op.k === "release") {
      const key = { quotaKey: `q${op.quota}`, subject: SUBJECTS[op.who]!, idempotencyKey: `k${op.key}` }
      const { released } = await store.release(key)
      const after = await driver.nowMs()
      const receipt = model.receipts.get(quotaReceiptId(key))
      if (receipt === undefined || receipt.released) { expect(released, what).toBe(false); continue }
      receipt.released = true
      const window = model.windows.get(receipt.bucket)
      const same = window?.resetAt === receipt.decision.resetAt
      if (released) {
        expect(same && receipt.decision.resetAt > before, what).toBe(true)
        window!.used -= receipt.amount
      } else expect(same && receipt.decision.resetAt > after, what).toBe(false)
      continue
    }
    const bucket = quotaBucketId(base(op))
    if (op.k === "inspect") {
      const decision = await store.inspect(base(op))
      const after = await driver.nowMs()
      expectWindow(decision.resetAt, WINDOWS[op.quota]!, before, after)
      const used = model.usedIn(bucket, decision.resetAt)
      expect(decision, what).toEqual({ allowed: used < op.limit, used, remaining: Math.max(op.limit - used, 0), resetAt: decision.resetAt })
      continue
    }
    const request: QuotaRequest = { ...base(op), amount: op.amount, ...(op.key === undefined ? {} : { idempotencyKey: `k${op.key}` }) }
    const receiptId = op.key === undefined ? undefined : quotaReceiptId({ ...request, idempotencyKey: `k${op.key}` })
    const receipt = receiptId === undefined ? undefined : model.receipts.get(receiptId)
    const signature = JSON.stringify([bucket, op.amount, op.limit])
    if (receipt !== undefined) {
      if (receipt.released || receipt.op !== signature) await expect(store.consume(request), what).rejects.toBeInstanceOf(ConflictError)
      else expect(await store.consume(request), what).toEqual(receipt.decision)
      continue
    }
    const decision = await store.consume(request)
    const after = await driver.nowMs()
    expectWindow(decision.resetAt, WINDOWS[op.quota]!, before, after)
    const used = model.usedIn(bucket, decision.resetAt)
    const allowed = used + op.amount <= op.limit
    const total = allowed ? used + op.amount : used
    expect(decision, what).toEqual({ allowed, used: total, remaining: Math.max(op.limit - total, 0), resetAt: decision.resetAt })
    if (!allowed) continue
    model.windows.set(bucket, { used: total, resetAt: decision.resetAt })
    if (receiptId !== undefined) model.receipts.set(receiptId, { op: signature, decision, bucket, amount: op.amount, released: false })
  }
  const windows = (await driver.windows()).map((row) => [String(row.bucket), Number(row.used), Number(row.reset_at_ms)])
  expect(windows.sort(), "stored counters").toEqual([...model.windows].map(([bucket, window]) => [bucket, window.used, window.resetAt]).sort())
  const receipts = (await driver.receipts()).map((row) => [String(row.receipt_key), Number(row.released)])
  expect(receipts.sort(), "stored receipts").toEqual([...model.receipts].map(([id, receipt]) => [id, receipt.released ? 1 : 0]).sort())
}

function* shrinkOps(ops: Op[]): Iterable<Op[]> {
  for (let index = 0; index < ops.length; index++) yield [...ops.slice(0, index), ...ops.slice(index + 1)]
}

/** Random calls against the real store and the model, across the edges of short windows. */
export function defineQuotaDifferential(driver: QuotaDifferentialDriver): void {
  it(`matches the reference model across window edges (${driver.label})`, async () => {
    await forAllAsync(`quota store differential (${driver.label})`, generateOps, (ops) => runOps(driver, ops), {
      runs: driver.runs ?? 60, shrink: shrinkOps, describe: (ops) => ops.map((op) => JSON.stringify(op)).join("\n"), maxShrinkSteps: 100,
    })
  }, PROPERTY_TIMEOUT_MS)

  it(`parallel callers on short windows stay within the limit of every window (${driver.label})`, async () => {
    await forAllAsync(`quota store concurrent windows (${driver.label})`, (rng) => ({
      limit: 1 + rng.int(6), workers: 3 + rng.int(6), calls: Array.from({ length: 5 + rng.int(6) }, () => ({ amount: 1 + rng.int(2), pause: rng.pick([0, 0, 5, 20]) })),
    }), async (c) => {
      await driver.reset()
      const spent = new Map<number, number[]>()
      await Promise.all(Array.from({ length: c.workers }, async (_, worker) => {
        for (const [call, { amount, pause }] of c.calls.entries()) {
          if (pause > 0) await new Promise((resolve) => setTimeout(resolve, pause))
          const request = { quotaKey: "race", subject: SUBJECTS[0], amount, limit: c.limit, windowMs: 50, idempotencyKey: `w${worker}-${call}` }
          // The same call twice at once, as a client that retries too early.
          const [first, second] = await Promise.all([driver.store.consume(request), driver.store.consume(request)])
          const counted = first.allowed ? first : second.allowed ? second : undefined
          if (first.allowed && second.allowed) expect(second).toEqual(first)
          if (counted !== undefined) spent.set(counted.resetAt, [...(spent.get(counted.resetAt) ?? []), amount])
        }
      }))
      for (const [resetAt, amounts] of spent) expect(amounts.reduce((sum, amount) => sum + amount, 0), `window ${resetAt}`).toBeLessThanOrEqual(c.limit)
    }, { runs: Math.ceil((driver.runs ?? 60) / 3) })
  }, PROPERTY_TIMEOUT_MS)

  it(`a refusal leaves no trace in the tables (${driver.label})`, async () => {
    await driver.reset()
    const request = { quotaKey: "trace", subject: SUBJECTS[0], limit: 2, windowMs: 1e15 }
    expect(await driver.store.consume({ ...request, amount: 3, idempotencyKey: "k1" })).toMatchObject({ allowed: false })
    expect([await driver.windows(), await driver.receipts()]).toEqual([[], []])
    await driver.store.consume({ ...request, amount: 2 })
    const before = await driver.windows()
    expect(await driver.store.consume({ ...request, amount: 1, idempotencyKey: "k1" })).toMatchObject({ allowed: false })
    expect([await driver.windows(), await driver.receipts()]).toEqual([before, []])
  })
}
