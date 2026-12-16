import { describe, expect, it } from "vitest"
import { Predicate } from "@xonava/core/domain"
import { createExecutionDeadline, type IoContext } from "@xonava/core/operation"
import {
  DEFAULT_REPOSITORY_READ_SOURCE,
  primaryReadSource,
  replicaReadSource,
  supportsInteractiveTransactions,
  type EntityDescriptor,
  type PersistenceProvider,
  type RepositoryReadSource,
  type SourceLagPort,
  type SourceLagReading,
} from "@xonava/core/persistence"
import { ReadConsistencyUnprovableError, type ReadConsistencyDeclaration, type ReadConsistencyRefusalReason } from "@xonava/core/query"

export interface ReadConsistencyContractOptions {
  /** A fresh provider over the adapter's one database, configured with `readSource` (the adapter's default when omitted). */
  readonly provider: (readSource?: RepositoryReadSource) => PersistenceProvider
  /** The registered entity the provider reads; unversioned, with a string primary key `idField`. */
  readonly descriptor: EntityDescriptor<Record<string, unknown>>
  readonly idField: string
  /** A new row with this id, valid for the entity. */
  readonly row: (id: string) => Record<string, unknown>
  /** Whether the adapter runs interactive transactions (PostgreSQL and MySQL do; D1 commits through atomic batches). */
  readonly interactiveTransactions: boolean
  /** The adapter's lag port bound to the same database, when it ships one: its reading must be well formed. */
  readonly lagPort?: SourceLagPort
  /** The adapter's lag port reading on a primary, when the adapter pins it (PostgreSQL reports zero; MySQL cannot tell and reports unknown). */
  readonly primaryLag?: "zero" | "unknown"
}

const fixedLag = (reading: SourceLagReading): SourceLagPort => ({ readLag: async () => reading })
const bounded = (maxLagMs: number, fallbackToPrimary?: boolean): ReadConsistencyDeclaration => ({ class: "bounded-stale", maxLagMs, ...(fallbackToPrimary === undefined ? {} : { fallbackToPrimary }) })
let counter = 0
const unique = (): string => `rc-${Date.now().toString(36)}-${(counter++).toString(36)}`

async function refusal(promise: Promise<unknown>, reason: ReadConsistencyRefusalReason): Promise<void> {
  const error = await promise.then(() => undefined, (caught: unknown) => caught)
  expect(error).toBeInstanceOf(ReadConsistencyUnprovableError)
  expect((error as ReadConsistencyUnprovableError).reason).toBe(reason)
}

/**
 * The read-consistency contract (docs/spec/query.md, "Read consistency classes"). Against a real database it proves that a
 * repository serves a declared class only when its read source proves it, refuses everything else with a typed error, serves
 * every class from the transaction's own connection inside a transaction (read-your-writes) and never claims `transaction`
 * outside one; an adapter without interactive transactions never proves `transaction`.
 */
export function runReadConsistencyContractTests(label: string, options: ReadConsistencyContractOptions): void {
  const { descriptor, idField } = options
  const find = (provider: PersistenceProvider, id: string, consistency?: ReadConsistencyDeclaration) =>
    provider.repository<Record<string, unknown>>(descriptor as never).findMany({ filter: Predicate.eq(idField, id), ...(consistency === undefined ? {} : { consistency }) })
  const seed = async (): Promise<string> => {
    const id = unique()
    await options.provider().repository<Record<string, unknown>>(descriptor as never).insert(options.row(id))
    return id
  }

  describe(`${label} read consistency contract`, () => {
    it("keeps today's default: a repository proves strong only", async () => {
      const id = await seed()
      expect((await find(options.provider(), id, "strong")).rows).toHaveLength(1)
      expect((await find(options.provider(), id)).rows).toHaveLength(1)
      for (const declaration of ["session", "eventual", bounded(60_000)] as ReadConsistencyDeclaration[]) await refusal(find(options.provider(), id, declaration), "source-not-proven")
      await expect(find(options.provider(DEFAULT_REPOSITORY_READ_SOURCE), id, "eventual")).rejects.toThrow('Read refused: consistency "eventual" is not proven for the selected datasource (source-not-proven)')
    })

    it("a primary read source serves strong, session, eventual and bounded-stale (lag zero), and never transaction outside a transaction", async () => {
      const id = await seed()
      const provider = options.provider(primaryReadSource())
      for (const declaration of ["strong", "session", "eventual", bounded(0), bounded(1, true)] as ReadConsistencyDeclaration[]) {
        expect((await find(provider, id, declaration)).rows, JSON.stringify(declaration)).toHaveLength(1)
      }
      await refusal(find(provider, id, "transaction"), "no-transaction")
    })

    it("a replica read source proves eventual, and bounded-stale only within the reported bound", async () => {
      const id = await seed()
      const within = options.provider(replicaReadSource(fixedLag({ kind: "lag", lagMs: 40, observedAtMs: Date.now() })))
      expect((await find(within, id, "eventual")).rows).toHaveLength(1)
      expect((await find(within, id, bounded(60_000))).rows).toHaveLength(1)
      await refusal(find(within, id, bounded(1)), "lag-exceeded")
      await refusal(find(within, id, bounded(1, true)), "lag-exceeded")
      await refusal(find(within, id, "strong"), "source-not-proven")
      await refusal(find(within, id, "session"), "source-not-proven")
      await refusal(find(within, id, "transaction"), "no-transaction")
      const unknown = options.provider(replicaReadSource(fixedLag({ kind: "unknown" })))
      await refusal(find(unknown, id, bounded(60_000)), "lag-unknown")
      expect((await find(unknown, id, "eventual")).rows).toHaveLength(1)
      const failing = options.provider(replicaReadSource({ readLag: async () => { throw new Error("lag probe failed") } }))
      await refusal(find(failing, id, bounded(60_000)), "lag-unknown")
    })

    it("reports what served a declared read, and nothing for a read that declared nothing", async () => {
      const id = await seed()
      const primary = options.provider(primaryReadSource())
      expect((await find(primary, id)).readSource).toBeUndefined()
      expect((await find(primary, id, "strong")).readSource).toEqual({ topology: "primary", effective: "strong", fellBackToPrimary: false })
      expect((await find(primary, id, bounded(5))).readSource).toEqual({ topology: "primary", effective: "bounded-stale", lagMs: 0, fellBackToPrimary: false })
      const replica = options.provider(replicaReadSource(fixedLag({ kind: "lag", lagMs: 40, observedAtMs: Date.now() })))
      expect((await find(replica, id, "eventual")).readSource).toEqual({ topology: "replica", effective: "eventual", fellBackToPrimary: false })
      const report = (await find(replica, id, bounded(60_000))).readSource
      expect(report).toMatchObject({ topology: "replica", effective: "bounded-stale", fellBackToPrimary: false })
      expect(report?.lagMs).toBeGreaterThanOrEqual(40)
      expect(report?.lagMs).toBeLessThanOrEqual(60_000)
    })

    it("refuses a malformed or forged declaration before it reaches the database", async () => {
      const id = await seed()
      const provider = options.provider(primaryReadSource())
      for (const forged of ["bounded-stale", { class: "bounded-stale" }, { class: "bounded-stale", maxLagMs: -5 }, { class: "bounded-stale", maxLagMs: 1, fallbackToPrimary: "yes" }, { class: "strong" }, "STRONG", 7]) {
        await expect(find(provider, id, forged as never), JSON.stringify(forged)).rejects.toThrow("query consistency is invalid")
      }
    })

    it("a read source cannot claim transaction or a class its topology cannot prove", () => {
      expect(() => options.provider({ topology: "primary", proves: ["transaction"] })).toThrow(/Repository read source refused: it lists transaction, which only a real operation transaction can prove\. Fix: remove transaction from proves\./)
      expect(() => options.provider({ topology: "replica", proves: ["strong"], lag: fixedLag({ kind: "unknown" }) })).toThrow(/replica cannot prove strong/)
      expect(() => options.provider({ topology: "replica", proves: ["bounded-stale"] })).toThrow(/lag port/)
    })

    if (options.interactiveTransactions) {
      it("inside a transaction every class reads the transaction's own writes, and transaction itself is provable", async () => {
        const id = unique()
        const root = options.provider()
        if (!supportsInteractiveTransactions(root)) throw new Error("provider lost its transaction support")
        // The adapter wraps what the callback throws, so assertion failures are carried out of it by hand.
        let failure: unknown
        await root.runInTransaction(async (scoped) => {
          try {
            await scoped.repository<Record<string, unknown>>(descriptor as never).insert(options.row(id))
            for (const declaration of ["transaction", "strong", "session", "eventual", bounded(0), bounded(1, true)] as ReadConsistencyDeclaration[]) {
              expect((await find(scoped, id, declaration)).rows, JSON.stringify(declaration)).toHaveLength(1)
            }
            // The write is invisible to the world: only the transaction's connection shows it, which is what promotion guarantees.
            expect((await find(options.provider(primaryReadSource()), id, "strong")).rows).toHaveLength(0)
          } catch (error) { failure = error }
          throw new Error("rollback after assertions")
        }).then(() => { throw new Error("the transaction was expected to roll back") }, () => undefined)
        if (failure !== undefined) throw failure
        expect((await find(root, id, "strong")).rows).toHaveLength(0)
      })

      it("inside a transaction a replica read source refuses every class", async () => {
        const replica = options.provider(replicaReadSource(fixedLag({ kind: "lag", lagMs: 0, observedAtMs: Date.now() })))
        if (!supportsInteractiveTransactions(replica)) throw new Error("provider lost its transaction support")
        await replica.runInTransaction(async (scoped) => {
          for (const declaration of ["transaction", "eventual", bounded(60_000), bounded(60_000, true)] as ReadConsistencyDeclaration[]) {
            await refusal(find(scoped, "any", declaration), "transaction-source-unavailable")
          }
        })
      })
    } else {
      it("an adapter without interactive transactions never proves transaction", async () => {
        const id = await seed()
        expect(options.provider().capabilities.interactiveTransactions).toBe(false)
        await refusal(find(options.provider(primaryReadSource()), id, "transaction"), "no-transaction")
        await refusal(find(options.provider(), id, "transaction"), "no-transaction")
      })
    }

    if (options.lagPort) {
      const port = options.lagPort
      it("the adapter's lag port reports a well-formed reading", async () => {
        const reading = await port.readLag()
        if (reading.kind === "lag") {
          expect(Number.isFinite(reading.lagMs) && reading.lagMs >= 0).toBe(true)
          expect(Number.isFinite(reading.observedAtMs) && reading.observedAtMs <= Date.now()).toBe(true)
          expect(options.primaryLag ?? "zero").toBe("zero")
          expect(reading.lagMs).toBe(0)
        } else {
          expect(reading).toEqual({ kind: "unknown" })
          expect(options.primaryLag).toBe("unknown")
        }
      })
      it("the adapter's lag port fails before the I/O when the io is aborted or expired", async () => {
        const controller = new AbortController()
        controller.abort()
        const aborted: IoContext = { signal: controller.signal }
        const expired: IoContext = { deadline: createExecutionDeadline(new Date(Date.now() - 1000)) }
        await expect(port.readLag(aborted)).rejects.toBeInstanceOf(Error)
        await expect(port.readLag(expired)).rejects.toBeInstanceOf(Error)
      })
    }
  })
}
