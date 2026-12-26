import { describe, expect, it } from "vitest"
import { ConflictError, ValidationError } from "@xonava/core/domain"
import { validateQuotaDecision, validateQuotaInspection, type QuotaDecision, type QuotaPort, type QuotaRequest, type QuotaRetentionPort, type QuotaSubject } from "@xonava/core/quota"

export interface QuotaStoreContractOptions {
  readonly name: string
  /** A store over tables that may hold other tests' rows: every case uses subjects of its own. */
  create(): Promise<QuotaPort & Partial<QuotaRetentionPort>> | (QuotaPort & Partial<QuotaRetentionPort>)
  /** Parallel calls in the race cases; default 40. */
  readonly parallel?: number
  /** The optional methods a store may leave out; each defaults to true, and a store that has the method must not set it to false. */
  readonly supports?: { readonly inspect?: boolean; readonly release?: boolean; readonly prune?: boolean }
}

/** One window from 1970 to the far future, so no case can cross an edge by chance. */
const ENDLESS_MS = 1e15

/** The behaviour every quota store has: the limit under concurrency, one count per idempotency key, separate subjects, fixed windows, and refusals that change nothing. */
export function runQuotaStoreContractTests(options: QuotaStoreContractOptions): void {
  const parallel = options.parallel ?? 40
  const run = Date.now().toString(36)
  let sequence = 0
  const subject = (patch: Partial<QuotaSubject> = {}): QuotaSubject => ({ scope: { kind: "tenant", tenantId: `t-${run}-${sequence++}` }, ...patch })
  const request = (patch: Partial<QuotaRequest> = {}): QuotaRequest => ({ quotaKey: "exports", subject: subject(), amount: 1, limit: 10, windowMs: ENDLESS_MS, ...patch })
  const supports = { inspect: true, release: true, prune: true, ...options.supports }
  const open = async () => {
    const store = await options.create()
    const consume = async (value: QuotaRequest): Promise<QuotaDecision> => validateQuotaDecision(value, await store.consume(value))
    const used = async ({ quotaKey, subject: who, limit, windowMs }: QuotaRequest): Promise<number> => {
      const query = { quotaKey, subject: who, limit, windowMs }
      return validateQuotaInspection(query, await store.inspect!(query)).used
    }
    return { store, consume, used }
  }
  /** Waits until the store's own clock is in a later window than `resetAt`. */
  const untilAfter = async (store: QuotaPort, value: QuotaRequest, resetAt: number): Promise<void> => {
    const probe = { ...value, quotaKey: `${value.quotaKey}-clock`, amount: 1, limit: Number.MAX_SAFE_INTEGER }
    delete (probe as { idempotencyKey?: string }).idempotencyKey
    while ((await store.consume(probe)).resetAt <= resetAt) await new Promise((resolve) => setTimeout(resolve, 20))
  }

  describe(`${options.name} quota store contract`, () => {
    it("states which optional methods it has", async () => {
      const { store } = await open()
      expect({ inspect: store.inspect !== undefined, release: store.release !== undefined, prune: store.prune !== undefined }).toEqual(supports)
    })

    it("allows exactly the limit and refuses the next unit", async () => {
      const { consume } = await open()
      const base = request({ limit: 5 })
      expect(await consume({ ...base, amount: 3 })).toMatchObject({ allowed: true, used: 3, remaining: 2, resetAt: ENDLESS_MS })
      expect(await consume({ ...base, amount: 3 })).toMatchObject({ allowed: false, used: 3, remaining: 2, resetAt: ENDLESS_MS })
      expect(await consume({ ...base, amount: 2 })).toMatchObject({ allowed: true, used: 5, remaining: 0 })
      expect(await consume(base)).toMatchObject({ allowed: false, used: 5, remaining: 0 })
    })

    it("refuses an amount above the whole limit and changes nothing", async () => {
      const { consume } = await open()
      const base = request({ limit: 5 })
      expect(await consume({ ...base, amount: 6 })).toMatchObject({ allowed: false, used: 0, remaining: 5, resetAt: ENDLESS_MS })
      expect(await consume({ ...base, amount: 5 })).toMatchObject({ allowed: true, used: 5 })
      expect(await consume({ ...base, amount: 6 })).toMatchObject({ allowed: false, used: 5, remaining: 0 })
    })

    it("applies the limit of the call, also when it was lowered or raised", async () => {
      const { consume } = await open()
      const base = request({ limit: 5, amount: 5 })
      await consume(base)
      expect(await consume({ ...base, limit: 3, amount: 1 })).toMatchObject({ allowed: false, used: 5, remaining: 0 })
      expect(await consume({ ...base, limit: 6, amount: 1 })).toMatchObject({ allowed: true, used: 6, remaining: 0 })
    })

    it("counts each scope, principal, plan, quota and window length apart", async () => {
      const { consume } = await open()
      const scope = subject().scope as { kind: "tenant"; tenantId: string }
      const others: QuotaRequest[] = [
        request({ subject: { scope } }),
        request({ subject: { scope: { kind: "tenant", tenantId: `${scope.tenantId} ` } } }),
        request({ subject: { scope: { kind: "tenant", tenantId: scope.tenantId.toUpperCase() } } }),
        request({ subject: { scope: { kind: "application", applicationKey: scope.tenantId } } }),
        request({ subject: { scope, principal: { id: "ü-1", kind: "human" } } }),
        request({ subject: { scope, principal: { id: "ü-1", kind: "service" } } }),
        request({ subject: { scope, principal: { id: "Ü-1", kind: "human" } } }),
        request({ subject: { scope, planKey: "pro" } }),
        request({ subject: { scope }, quotaKey: "Exports" }),
        request({ subject: { scope }, quotaKey: "é".repeat(200) }),
        request({ subject: { scope }, windowMs: ENDLESS_MS + 1 }),
      ]
      for (const other of others) expect(await consume(other), JSON.stringify(other)).toMatchObject({ allowed: true, used: 1 })
    })

    it("counts the largest numbers exactly", async () => {
      const { consume } = await open()
      const base = request({ limit: Number.MAX_SAFE_INTEGER, windowMs: Number.MAX_SAFE_INTEGER })
      expect(await consume({ ...base, amount: Number.MAX_SAFE_INTEGER - 1 })).toMatchObject({ allowed: true, remaining: 1, resetAt: Number.MAX_SAFE_INTEGER })
      expect(await consume({ ...base, amount: 2 })).toMatchObject({ allowed: false, remaining: 1 })
      expect(await consume({ ...base, amount: Number.MAX_SAFE_INTEGER })).toMatchObject({ allowed: false, remaining: 1 })
      expect(await consume(base)).toMatchObject({ allowed: true, used: Number.MAX_SAFE_INTEGER, remaining: 0 })
    })

    it("refuses a malformed request", async () => {
      const { store } = await open()
      const invalid: Array<Partial<QuotaRequest>> = [
        { amount: 0 }, { amount: 1.5 }, { limit: 0 }, { windowMs: 0 }, { quotaKey: "" }, { quotaKey: "x".repeat(201) }, { quotaKey: "a\0b" }, { quotaKey: "\ud800" },
        { idempotencyKey: "" }, { idempotencyKey: "a\0b" }, { idempotencyKey: "\ud800" }, { subject: null as never },
      ]
      for (const patch of invalid) await expect(store.consume(request(patch)), JSON.stringify(patch)).rejects.toBeInstanceOf(ValidationError)
    })

    it("counts an idempotency key once and repeats its first decision", async () => {
      const { consume } = await open()
      const base = request({ amount: 2 })
      const keyed = { ...base, idempotencyKey: "key-1" }
      const first = await consume(keyed)
      expect(first).toMatchObject({ allowed: true, used: 2, remaining: 8 })
      await consume({ ...base, amount: 8 })
      expect(await consume(keyed)).toEqual(first)
      expect(await consume(base)).toMatchObject({ allowed: false, used: 10 })
    })

    it("refuses a key reused with another amount, limit or window, and counts nothing", async () => {
      const { consume } = await open()
      const keyed = request({ amount: 2, idempotencyKey: "key-1" })
      await consume(keyed)
      for (const patch of [{ amount: 3 }, { amount: 99 }, { limit: 11 }, { windowMs: ENDLESS_MS + 1 }]) await expect(consume({ ...keyed, ...patch }), JSON.stringify(patch)).rejects.toBeInstanceOf(ConflictError)
      expect(await consume({ ...keyed, idempotencyKey: "key-2" })).toMatchObject({ used: 4 })
      expect(await consume({ ...keyed, idempotencyKey: "key-3", windowMs: ENDLESS_MS + 1 })).toMatchObject({ used: 2 })
    })

    it("keeps a key to its own quota and subject", async () => {
      const { consume } = await open()
      const keyed = request({ idempotencyKey: "shared" })
      await consume(keyed)
      expect(await consume({ ...keyed, quotaKey: "imports", amount: 4 })).toMatchObject({ used: 4 })
      expect(await consume({ ...keyed, subject: subject(), amount: 5 })).toMatchObject({ used: 5 })
    })

    it("does not remember a refused key, so a retry is decided again", async () => {
      const { consume } = await open()
      const base = request({ limit: 2, amount: 2 })
      await consume(base)
      const keyed = { ...base, amount: 1, idempotencyKey: "late" }
      expect(await consume(keyed)).toMatchObject({ allowed: false })
      expect(await consume({ ...keyed, limit: 3 })).toMatchObject({ allowed: true, used: 3 })
    })

    it("starts from zero in the next window and still repeats an older key", async () => {
      const { store, consume } = await open()
      const base = request({ windowMs: 300, limit: 2 })
      const first = await consume({ ...base, amount: 2, idempotencyKey: "old" })
      expect(first.resetAt % 300).toBe(0)
      await untilAfter(store, base, first.resetAt)
      expect(await consume({ ...base, amount: 2, idempotencyKey: "old" })).toEqual(first)
      const next = await consume(base)
      expect(next).toMatchObject({ allowed: true, used: 1 })
      expect(next.resetAt).toBeGreaterThan(first.resetAt)
      expect(next.resetAt % 300).toBe(0)
    })

    it("never exceeds the limit when many callers race", async () => {
      const { consume } = await open()
      const limit = Math.ceil(parallel / 3)
      const base = request({ limit })
      const decisions = await Promise.all(Array.from({ length: parallel }, () => consume(base)))
      expect(decisions.filter((decision) => decision.allowed).map((decision) => decision.used).sort((a, b) => a - b)).toEqual(Array.from({ length: limit }, (_, index) => index + 1))
      expect(await consume(base)).toMatchObject({ allowed: false, used: limit })
    })

    it("counts each key once when copies of many keys race for the last units", async () => {
      const { consume } = await open()
      const keys = Math.ceil(parallel / 4)
      const base = request({ amount: 3, limit: Math.floor(keys / 2) * 3 + 1 })
      const decisions = await Promise.all(Array.from({ length: keys * 4 }, async (_, index) => ({ key: index % keys, decision: await consume({ ...base, idempotencyKey: `race-${index % keys}` }) })))
      const allowed = decisions.filter(({ decision }) => decision.allowed)
      const won = new Set(allowed.map(({ key }) => key))
      expect(won.size).toBe(Math.floor(keys / 2))
      for (const key of won) expect(new Set(allowed.filter((entry) => entry.key === key).map(({ decision }) => decision.used)).size, `key ${key}`).toBe(1)
      expect(await consume({ ...base, amount: 1 })).toMatchObject({ allowed: true, used: base.limit, remaining: 0 })
    })

    it("lets one of several racing requests use a key, whatever they ask for", async () => {
      const { store } = await open()
      const base = request({ limit: 1000, idempotencyKey: "same" })
      const results = await Promise.allSettled(Array.from({ length: 12 }, (_, index) => store.consume({ ...base, amount: 1 + (index % 3), windowMs: ENDLESS_MS + (index % 2) })))
      const winners = results.filter((result): result is PromiseFulfilledResult<QuotaDecision> => result.status === "fulfilled").map((result) => result.value.used)
      expect(new Set(winners).size).toBe(1)
      for (const result of results) if (result.status === "rejected") expect(result.reason).toBeInstanceOf(ConflictError)
      const counted = await Promise.all([ENDLESS_MS, ENDLESS_MS + 1].map(async (windowMs) => (await store.consume({ quotaKey: base.quotaKey, subject: base.subject, amount: 1, limit: 1000, windowMs })).used - 1))
      expect(counted.reduce((sum, value) => sum + value, 0)).toBe(winners[0])
    })

    if (supports.inspect) {
      it("inspects without counting", async () => {
        const { consume, used } = await open()
        const base = request({ amount: 4 })
        expect(await used(base)).toBe(0)
        await consume(base)
        expect(await used(base)).toBe(4)
        expect(await used(base)).toBe(4)
        expect(await used({ ...base, limit: 3 })).toBe(4)
        await consume({ ...base, amount: 7 })
        expect(await used(base)).toBe(4)
      })
    }

    if (supports.release) {
      const key = ({ quotaKey, subject: who }: QuotaRequest, idempotencyKey: string) => ({ quotaKey, subject: who, idempotencyKey })

      it("gives units back once, and the key cannot count again", async () => {
        const { store, consume } = await open()
        const base = request({ limit: 5 })
        const keyed = { ...base, amount: 3, idempotencyKey: "job-1" }
        expect(await store.release!(key(base, "job-1"))).toEqual({ released: false })
        await consume(keyed)
        await consume({ ...base, amount: 2 })
        expect(await store.release!(key({ ...base, quotaKey: "imports" }, "job-1"))).toEqual({ released: false })
        const results = await Promise.all(Array.from({ length: 8 }, () => store.release!(key(base, "job-1"))))
        expect(results.filter((result) => result.released)).toHaveLength(1)
        await expect(consume(keyed)).rejects.toBeInstanceOf(ConflictError)
        expect(await consume({ ...base, amount: 3 })).toMatchObject({ allowed: true, used: 5 })
      })

      it("gives nothing back to a later window", async () => {
        const { store, consume } = await open()
        const base = request({ windowMs: 300, limit: 1000 })
        const first = await consume({ ...base, amount: 5, idempotencyKey: "job-1" })
        await untilAfter(store, base, first.resetAt)
        const before = await consume({ ...base, amount: 7 })
        expect(await store.release!(key(base, "job-1"))).toEqual({ released: false })
        const after = await consume(base)
        expect(after.used).toBe(after.resetAt === before.resetAt ? 8 : 1)
      })

      it("keeps the limit while callers use and give back at the same time", async () => {
        const { store, consume } = await open()
        const base = request({ limit: 5 })
        let held = 0
        await Promise.all(Array.from({ length: 12 }, async (_, worker) => {
          for (let round = 0; round < 3; round++) {
            const idempotencyKey = `w${worker}-${round}`
            const decision = await consume({ ...base, idempotencyKey })
            if (!decision.allowed) continue
            held += 1
            expect(held).toBeLessThanOrEqual(5)
            held -= 1
            expect(await store.release!(key(base, idempotencyKey))).toEqual({ released: true })
          }
        }))
        expect(await consume({ ...base, amount: 5 })).toMatchObject({ allowed: true, used: 5 })
      })
    }

    if (supports.prune) {
      it("prunes finished windows and their keys, and leaves open ones", async () => {
        const { store, consume } = await open()
        const long = request({ amount: 2, idempotencyKey: "stays" })
        const brief = request({ windowMs: 300, amount: 2, idempotencyKey: "goes" })
        const kept = await consume(long)
        const gone = await consume(brief)
        await untilAfter(store, brief, gone.resetAt)
        const day = await store.prune!({ olderThanMs: 86_400_000 })
        expect(day.deleted).toBeGreaterThanOrEqual(0)
        expect(await consume(brief)).toEqual(gone)
        if (store.countPrunable !== undefined) {
          expect(await store.countPrunable({ olderThanMs: 0, cap: 1 })).toEqual({ count: 1, capped: true })
          expect((await store.countPrunable({ olderThanMs: 0, cap: 10_000 })).count).toBeGreaterThanOrEqual(2)
        }
        expect(await store.prune!({ olderThanMs: 0, limit: 1 })).toEqual({ deleted: 1 })
        while ((await store.prune!({ olderThanMs: 0, limit: 100 })).deleted === 100) { /* until fewer than the limit were left */ }
        const again = await consume(brief)
        expect(again.used).toBe(2)
        expect(again.resetAt).toBeGreaterThan(gone.resetAt)
        expect(await consume(long)).toEqual(kept)
        await expect(store.prune!({ olderThanMs: -1 })).rejects.toThrow(/olderThanMs/)
        await expect(store.prune!({ olderThanMs: 0, limit: 0 })).rejects.toThrow(/limit/)
      })
    }
  })
}
