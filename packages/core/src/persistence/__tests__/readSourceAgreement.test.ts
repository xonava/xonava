import { describe, expect, it } from "vitest"
import { ReadConsistencyUnprovableError, type ReadConsistencyClass, type ReadConsistencyDeclaration } from "../../query/readConsistency"
import type { DatasourceKey } from "../datasource"
import { assertRepositoryReadConsistency, reportReadSourceSelection, selectReadSource, type RepositoryReadSource, type SourceLagPort, type SourceLagReading } from "../readSource"

// Two paths decide whether one source serves a declared class: the router's `selectReadSource` and a repository's
// `assertRepositoryReadConsistency`. For a single source they must agree on every declaration: same outcome, same reason.
const NOW = 1_700_000_000_000
const clock = { now: () => new Date(NOW) }
const readings: Record<string, SourceLagReading> = {
  fresh: { kind: "lag", lagMs: 10, observedAtMs: NOW },
  atBound: { kind: "lag", lagMs: 100, observedAtMs: NOW },
  stale: { kind: "lag", lagMs: 101, observedAtMs: NOW },
  aged: { kind: "lag", lagMs: 10, observedAtMs: NOW - 91 },
  unknown: { kind: "unknown" },
  future: { kind: "lag", lagMs: 1, observedAtMs: NOW + 1 },
}
const subsets = <T,>(items: readonly T[]): T[][] => items.reduce<T[][]>((all, item) => all.concat(all.map(subset => [...subset, item])), [[]])
const declarations: ReadConsistencyDeclaration[] = ["strong", "session", "eventual", "transaction", { class: "bounded-stale", maxLagMs: 100 }, { class: "bounded-stale", maxLagMs: 100, fallbackToPrimary: true }, { class: "bounded-stale", maxLagMs: 0 }]
const primaryProves: ReadConsistencyClass[] = ["strong", "session", "eventual", "bounded-stale"]
const replicaProves: ReadConsistencyClass[] = ["eventual", "bounded-stale"]

/** The report a served read carries, or the refusal reason. Both paths must tell the caller the same thing. */
async function reportOutcome(run: () => Promise<{ readonly topology: string; readonly effective: string; readonly lagMs?: number; readonly fellBackToPrimary: boolean }>): Promise<unknown> {
  try { const { topology, effective, lagMs, fellBackToPrimary } = await run(); return { topology, effective, lagMs, fellBackToPrimary } } catch (error) {
    if (error instanceof ReadConsistencyUnprovableError) return error.reason
    throw error
  }
}

async function outcome(run: () => Promise<unknown>): Promise<string> {
  try { await run(); return "served" } catch (error) {
    if (error instanceof ReadConsistencyUnprovableError) return error.reason
    throw error
  }
}

describe("selectReadSource agrees with the repository gate for one source", () => {
  const cases: { readonly name: string; readonly source: RepositoryReadSource; readonly inTransaction: boolean }[] = []
  for (const inTransaction of [false, true]) {
    for (const proves of subsets(primaryProves)) cases.push({ name: `primary [${proves}] tx=${inTransaction}`, source: { topology: "primary", proves }, inTransaction })
    for (const proves of subsets(replicaProves)) {
      for (const [label, reading] of Object.entries(readings)) {
        const lag: SourceLagPort = { readLag: async () => reading }
        cases.push({ name: `replica [${proves}] lag=${label} tx=${inTransaction}`, source: { topology: "replica", proves, ...(proves.includes("bounded-stale") ? { lag } : {}) }, inTransaction })
      }
    }
  }
  it("covers a large matrix", () => { expect(cases.length).toBeGreaterThan(75) })
  for (const entry of cases) {
    it(entry.name, async () => {
      for (const declaration of declarations) {
        const viaGate = await outcome(() => assertRepositoryReadConsistency(declaration, entry.source, { inTransaction: entry.inTransaction, clock }))
        const candidate = {
          source: "only" as DatasourceKey,
          capabilities: { readConsistency: entry.inTransaction && entry.source.topology === "primary" ? [...entry.source.proves, "transaction" as const] : [...entry.source.proves], topology: entry.source.topology, writable: entry.source.topology === "primary", localTransactions: entry.source.topology === "primary" },
          ...(entry.source.lag ? { lag: entry.source.lag } : {}),
        }
        const viaSelection = await outcome(() => selectReadSource({ declaration, candidates: [candidate], ...(entry.inTransaction ? { transaction: { source: "only" as DatasourceKey } } : {}), clock }))
        expect(viaSelection, `${entry.name} ${JSON.stringify(declaration)}`).toBe(viaGate)
        // A source that proves a class also says the same thing about it on both paths: where it came from, the class, the lag.
        const gateReport = await reportOutcome(() => assertRepositoryReadConsistency(declaration, entry.source, { inTransaction: entry.inTransaction, clock }))
        const selectionReport = await reportOutcome(async () => reportReadSourceSelection(await selectReadSource({ declaration, candidates: [candidate], ...(entry.inTransaction ? { transaction: { source: "only" as DatasourceKey } } : {}), clock })))
        expect(selectionReport, `${entry.name} ${JSON.stringify(declaration)} report`).toEqual(gateReport)
      }
    })
  }
})
