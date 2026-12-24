import { describe, expect, it, vi } from "vitest"
import { evaluatePredicate, type PredicateNode } from "@xonava/core/domain"
import { assertIoActive } from "@xonava/core/operation"
import { assertRepositoryReadConsistency, assertRepositoryReadSource, type EntityDescriptor, type PersistenceProvider, type RepositoryReadSource, type SourceLagPort } from "@xonava/core/persistence"
import { validateQueryPlan, type ReadConsistencyDeclaration } from "@xonava/core/query"
import { systemClock } from "../../core/src/kernel/clock"
import { runReadConsistencyContractTests, type ReadConsistencyContractOptions } from "../src/contracts/read-consistency"
import { failingCases } from "./captureContract"

vi.mock("vitest", async (load) => (await import("./captureContract")).mockVitest(await load()))

type Row = Record<string, unknown>

/** A one-database provider built on core's repository gate; `gated: false` is the broken one, which ignores declarations. */
function database(interactive: boolean, gated = true) {
  const committed: Row[] = []
  const provider = (configured?: RepositoryReadSource, rows: Row[] = committed, inTransaction = false): PersistenceProvider => {
    const source = assertRepositoryReadSource(configured)
    return {
      capabilities: { interactiveTransactions: interactive },
      repository: () => ({
        insert: async (row: Row) => { rows.push({ ...row }); return row },
        findMany: async (query: { filter?: PredicateNode; consistency?: ReadConsistencyDeclaration }) => {
          if (gated && query.consistency !== undefined) validateQueryPlan({ consistency: query.consistency })
          const proof = gated && query.consistency !== undefined ? await assertRepositoryReadConsistency(query.consistency, source, { inTransaction }) : undefined
          return { rows: rows.filter((row) => !query.filter || evaluatePredicate(row, query.filter)), ...(proof ? { readSource: proof } : {}) }
        },
      }),
      ...(interactive ? {
        runInTransaction: async (work: (scoped: PersistenceProvider) => Promise<unknown>) => {
          const draft = [...committed]
          const result = await work(provider(configured, draft, true))
          committed.splice(0, committed.length, ...draft)
          return result
        },
      } : {}),
    } as unknown as PersistenceProvider
  }
  return provider
}

const lagPort = (reading: "zero" | "unknown"): SourceLagPort => ({
  readLag: async (io) => {
    assertIoActive(io, systemClock)
    return reading === "zero" ? { kind: "lag", lagMs: 0, observedAtMs: Date.now() } : { kind: "unknown" }
  },
})
const options = (interactive: boolean, extra: Partial<ReadConsistencyContractOptions> = {}, gated = true): ReadConsistencyContractOptions => ({
  provider: database(interactive, gated),
  descriptor: { name: "rc_rows", primaryKey: "id", fields: { id: { type: "string" } } } as EntityDescriptor<Row>,
  idField: "id",
  row: (id) => ({ id }),
  interactiveTransactions: interactive,
  ...extra,
})

runReadConsistencyContractTests("interactive memory", options(true, { lagPort: lagPort("zero") }))
runReadConsistencyContractTests("batch-only memory", options(false, { lagPort: lagPort("unknown"), primaryLag: "unknown" }))

describe("the read consistency contract rejects a broken adapter", () => {
  it("fails a provider that ignores the declared class", async () => {
    const { failed } = await failingCases(() => runReadConsistencyContractTests("ungated", options(true, {}, false)))
    expect(failed).toEqual(expect.arrayContaining([
      "keeps today's default: a repository proves strong only",
      "a replica read source proves eventual, and bounded-stale only within the reported bound",
      "refuses a malformed or forged declaration before it reaches the database",
      "inside a transaction a replica read source refuses every class",
    ]))
  })

  it("fails a lag port that reports a negative lag and ignores a cancelled io", async () => {
    const broken: SourceLagPort = { readLag: async () => ({ kind: "lag", lagMs: -1, observedAtMs: Date.now() }) }
    const { failed } = await failingCases(() => runReadConsistencyContractTests("bad port", options(false, { lagPort: broken })))
    expect(failed).toEqual(["the adapter's lag port reports a well-formed reading", "the adapter's lag port fails before the I/O when the io is aborted or expired"])
  })
})
