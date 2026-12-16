import { describe, expect, it, vi } from "vitest"
import { ConfigurationError } from "../../domain/errors"
import { createExecutionDeadline } from "../../operation/deadline"
import { ReadConsistencyUnprovableError, type ReadConsistencyDeclaration } from "../../query/readConsistency"
import type { DatasourceCapabilities, DatasourceKey } from "../datasource"
import {
  assertReadSourceSelection,
  assertRepositoryReadConsistency,
  assertRepositoryReadSource,
  DEFAULT_REPOSITORY_READ_SOURCE,
  isReadSourceSelection,
  primaryReadSource,
  reportReadSourceSelection,
  replicaReadSource,
  selectReadSource,
  topologyOf,
  type ReadSourceCandidate,
  type SourceLagPort,
  type SourceLagReading,
} from "../readSource"

const NOW = 1_700_000_000_000
const clock = { now: () => new Date(NOW) }
const primaryCaps: DatasourceCapabilities = { readConsistency: ["strong", "session", "eventual", "bounded-stale", "transaction"], writable: true, localTransactions: true }
const replicaCaps: DatasourceCapabilities = { readConsistency: ["eventual", "bounded-stale"], writable: false, localTransactions: false }
const lagOf = (reading: SourceLagReading | (() => Promise<SourceLagReading>)): SourceLagPort => ({ readLag: vi.fn(async () => (typeof reading === "function" ? reading() : reading)) })
const reading = (lagMs: number, ageMs = 0): SourceLagReading => ({ kind: "lag", lagMs, observedAtMs: NOW - ageMs })
const primary = (source = "primary", caps = primaryCaps): ReadSourceCandidate => ({ source: source as DatasourceKey, capabilities: caps })
const eventualOnlyCaps: DatasourceCapabilities = { ...replicaCaps, readConsistency: ["eventual"] }
const replica = (source: string, lag: SourceLagPort | undefined, caps = lag ? replicaCaps : eventualOnlyCaps): ReadSourceCandidate => ({ source: source as DatasourceKey, capabilities: caps, ...(lag ? { lag } : {}) })
const bounded = (maxLagMs: number, fallbackToPrimary?: boolean): ReadConsistencyDeclaration => ({ class: "bounded-stale", maxLagMs, ...(fallbackToPrimary === undefined ? {} : { fallbackToPrimary }) })
const select = (declaration: ReadConsistencyDeclaration, candidates: readonly ReadSourceCandidate[], transaction?: { source: DatasourceKey }) => selectReadSource({ declaration, candidates, clock, ...(transaction ? { transaction } : {}) })
const refusal = async (promise: Promise<unknown>): Promise<ReadConsistencyUnprovableError> => {
  const error = await promise.then(() => undefined, (caught: unknown) => caught)
  expect(error).toBeInstanceOf(ReadConsistencyUnprovableError)
  expect(error).toBeInstanceOf(ConfigurationError)
  return error as ReadConsistencyUnprovableError
}

describe("selectReadSource: classes and sources", () => {
  it("serves strong and session from a primary that lists them", async () => {
    expect(await select("strong", [replica("r", lagOf(reading(0))), primary()])).toMatchObject({ source: "primary", effective: "strong", topology: "primary", promoted: false, fellBackToPrimary: false })
    expect(await select("session", [primary()])).toMatchObject({ source: "primary", effective: "session" })
  })
  it("refuses strong when only replicas, or primaries that do not list it, are configured", async () => {
    expect((await refusal(select("strong", [replica("r", lagOf(reading(0)))]))).reason).toBe("source-not-proven")
    expect((await refusal(select("strong", [primary("p", { ...primaryCaps, readConsistency: ["eventual"] })]))).reason).toBe("source-not-proven")
    expect((await refusal(select("strong", []))).reason).toBe("no-source")
  })
  it("never lets a replica prove strong or session by listing them", async () => {
    const lying = { ...replicaCaps, readConsistency: ["strong", "eventual"] } as DatasourceCapabilities
    await expect(select("strong", [replica("r", undefined, lying)])).rejects.toThrow(/replica cannot prove strong/)
    await expect(select("session", [replica("r", undefined, { ...replicaCaps, readConsistency: ["session"] })])).rejects.toThrow(/replica cannot prove session/)
    await expect(select("eventual", [replica("r", undefined, { ...replicaCaps, readConsistency: ["transaction"] })])).rejects.toThrow(/replica cannot prove transaction/)
  })
  it("serves eventual from a replica in declared order, then from a primary", async () => {
    expect(await select("eventual", [primary(), replica("r1", undefined), replica("r2", undefined)])).toMatchObject({ source: "r1", effective: "eventual", topology: "replica" })
    expect(await select("eventual", [primary()])).toMatchObject({ source: "primary" })
    expect((await refusal(select("eventual", [primary("p", { ...primaryCaps, readConsistency: ["strong"] })]))).reason).toBe("source-not-proven")
    expect((await refusal(select("eventual", []))).reason).toBe("no-source")
  })
  it("rejects duplicate candidates, unknown classes and a writable replica", async () => {
    await expect(select("strong", [primary("a"), primary("a")])).rejects.toThrow('Read source candidate a is listed twice, so a read could pick either. Fix: list each source key once.')
    await expect(select("strong", [primary("a", { ...primaryCaps, readConsistency: ["strongest" as never] })])).rejects.toThrow(/unknown read consistency class/)
    await expect(select("strong", [primary("a", { ...primaryCaps, topology: "replica" })])).rejects.toThrow(/writable datasource cannot be a replica/)
    await expect(select("strong", [primary("a", { ...primaryCaps, topology: "leader" as never })])).rejects.toThrow(/primary or replica/)
    await expect(select("strong", [primary("a", { ...primaryCaps, readConsistency: "strong" as never })])).rejects.toThrow(/must be an array/)
    await expect(select("strong", [primary("a", { ...primaryCaps, localTransactions: false })])).rejects.toThrow(/without local transactions/)
    await expect(select("strong", [replica("r", { readLag: "no" } as never)])).rejects.toThrow(/implement readLag/)
  })
  it("derives the topology from writability unless declared", () => {
    expect(topologyOf(primaryCaps)).toBe("primary")
    expect(topologyOf(replicaCaps)).toBe("replica")
    expect(topologyOf({ ...replicaCaps, topology: "primary" })).toBe("primary")
  })
  it("rejects malformed declarations", async () => {
    for (const bad of ["bounded-stale", "bogus", undefined, null, 1, { class: "bounded-stale" }, { class: "bounded-stale", maxLagMs: -1 }, { class: "bounded-stale", maxLagMs: 1.5 }, { class: "bounded-stale", maxLagMs: Number.NaN }, { class: "bounded-stale", maxLagMs: 1, fallbackToPrimary: "yes" }, { class: "bounded-stale", maxLagMs: 1, extra: true }, { class: "strong" }]) {
      await expect(select(bad as never, [primary()])).rejects.toThrow('Read consistency declaration refused: it is neither a known class nor a well-formed bounded-stale object. Fix: use strong, session, eventual or transaction, or { class: "bounded-stale", maxLagMs: <integer>, fallbackToPrimary?: boolean }.')
    }
  })
})

describe("selectReadSource: bounded-stale", () => {
  it("serves from a replica whose measured lag is within the bound", async () => {
    const selection = await select(bounded(1000), [replica("r", lagOf(reading(400))), primary()])
    expect(selection).toMatchObject({ source: "r", effective: "bounded-stale", lagMs: 400, fellBackToPrimary: false, selectedAtMs: NOW, expiresAtMs: NOW + 600 })
  })
  it("accepts a lag exactly at the bound and refuses one millisecond over it", async () => {
    expect(await select(bounded(1000), [replica("r", lagOf(reading(1000)))])).toMatchObject({ source: "r", expiresAtMs: NOW })
    expect((await refusal(select(bounded(999), [replica("r", lagOf(reading(1000)))]))).reason).toBe("lag-exceeded")
  })
  it("counts the age of the measurement toward the lag", async () => {
    expect(await select(bounded(1000), [replica("r", lagOf(reading(400, 600)))])).toMatchObject({ lagMs: 1000 })
    expect((await refusal(select(bounded(1000), [replica("r", lagOf(reading(400, 601)))]))).reason).toBe("lag-exceeded")
  })
  it("tries the next replica when the first is too far behind", async () => {
    expect(await select(bounded(500), [replica("slow", lagOf(reading(5000))), replica("fast", lagOf(reading(10)))])).toMatchObject({ source: "fast" })
  })
  it("refuses, by default, when no replica proves the bound, even with a primary configured", async () => {
    expect((await refusal(select(bounded(100), [replica("r", lagOf(reading(5000))), primary()]))).reason).toBe("lag-exceeded")
    expect((await refusal(select(bounded(100), [replica("r", lagOf({ kind: "unknown" })), primary()]))).reason).toBe("lag-unknown")
  })
  it("falls back to the primary only when the declaration allows it, and says so", async () => {
    expect(await select(bounded(100, true), [replica("r", lagOf(reading(5000))), primary()])).toMatchObject({ source: "primary", effective: "bounded-stale", fellBackToPrimary: true, lagMs: 0 })
    expect(await select(bounded(100, true), [replica("r", lagOf({ kind: "unknown" })), primary()])).toMatchObject({ source: "primary", fellBackToPrimary: true })
    expect((await refusal(select(bounded(100, false), [replica("r", lagOf(reading(5000))), primary()]))).reason).toBe("lag-exceeded")
  })
  it("still refuses when the fallback is allowed but no primary proves bounded-stale", async () => {
    const strongOnly = primary("p", { ...primaryCaps, readConsistency: ["strong"] })
    expect((await refusal(select(bounded(100, true), [replica("r", lagOf(reading(5000))), strongOnly]))).reason).toBe("lag-exceeded")
  })
  it("serves from a lone primary without it being a fallback, and refuses when it does not list the class", async () => {
    expect(await select(bounded(0), [primary()])).toMatchObject({ source: "primary", fellBackToPrimary: false, lagMs: 0 })
    expect((await refusal(select(bounded(0), [primary("p", { ...primaryCaps, readConsistency: ["strong"] })]))).reason).toBe("source-not-proven")
    expect((await refusal(select(bounded(0), []))).reason).toBe("no-source")
  })
  it("refuses a replica that lists bounded-stale but reports no usable lag", async () => {
    await expect(select(bounded(100), [replica("r", undefined, replicaCaps)])).rejects.toThrow(/lag port/)
    for (const bad of [{ kind: "lag", lagMs: -1, observedAtMs: NOW }, { kind: "lag", lagMs: Number.NaN, observedAtMs: NOW }, { kind: "lag", lagMs: Number.POSITIVE_INFINITY, observedAtMs: NOW }, { kind: "lag", lagMs: 1, observedAtMs: NOW + 1 }, { kind: "lag", lagMs: 1, observedAtMs: Number.NaN }, { kind: "lag", lagMs: "1", observedAtMs: NOW }, { kind: "lag" }, { kind: "bogus" }, null, undefined, 7]) {
      expect((await refusal(select(bounded(1_000_000), [replica("r", lagOf(bad as never))]))).reason, JSON.stringify(bad)).toBe("lag-unknown")
    }
  })
  it("treats a failing lag port as unknown lag, not as in sync", async () => {
    const failing = lagOf(async () => { throw new Error("connection reset") })
    expect((await refusal(select(bounded(1_000_000), [replica("r", failing)]))).reason).toBe("lag-unknown")
    expect(await select(bounded(1_000_000, true), [replica("r", failing), primary()])).toMatchObject({ source: "primary", fellBackToPrimary: true })
  })
  it("does not consult a replica that does not list bounded-stale", async () => {
    const port = lagOf(reading(0))
    const eventualOnly = replica("r", port, { ...replicaCaps, readConsistency: ["eventual"] })
    expect((await refusal(select(bounded(100), [eventualOnly]))).reason).toBe("source-not-proven")
    expect(port.readLag).not.toHaveBeenCalled()
  })
  it("propagates cancellation and deadlines instead of reporting unknown lag", async () => {
    const controller = new AbortController()
    const port = lagOf(async () => { controller.abort(); throw new Error("aborted") })
    await expect(selectReadSource({ declaration: bounded(100), candidates: [replica("r", port)], clock, io: { signal: controller.signal } })).rejects.not.toBeInstanceOf(ReadConsistencyUnprovableError)
    const expired = createExecutionDeadline(new Date(NOW - 1))
    const untouched = lagOf(reading(0))
    await expect(selectReadSource({ declaration: bounded(100), candidates: [replica("r", untouched)], clock, io: { deadline: expired } })).rejects.not.toBeInstanceOf(ReadConsistencyUnprovableError)
    expect(untouched.readLag).not.toHaveBeenCalled()
    const late = createExecutionDeadline(new Date(NOW + 1000))
    const passing = lagOf(reading(0))
    await selectReadSource({ declaration: bounded(100), candidates: [replica("r", passing)], clock, io: { deadline: late } })
    expect(passing.readLag).toHaveBeenCalledWith({ deadline: late })
  })
})

describe("selectReadSource: transactions", () => {
  it("refuses transaction outside a transaction", async () => {
    expect((await refusal(select("transaction", [primary()]))).reason).toBe("no-transaction")
  })
  it("serves transaction from the source that holds the transaction", async () => {
    expect(await select("transaction", [replica("r", undefined), primary()], { source: "primary" as DatasourceKey })).toMatchObject({ source: "primary", effective: "transaction", requested: "transaction", promoted: false })
  })
  it("promotes every weaker class to the transaction source and never reads a replica there", async () => {
    const port = lagOf(reading(0))
    for (const declaration of ["strong", "session", "eventual", bounded(10_000), bounded(10_000, true)] as ReadConsistencyDeclaration[]) {
      const selection = await select(declaration, [replica("r", port), primary()], { source: "primary" as DatasourceKey })
      expect(selection).toMatchObject({ source: "primary", effective: "transaction", promoted: true })
    }
    expect(port.readLag).not.toHaveBeenCalled()
  })
  it("refuses when the transaction source is not a candidate, is a replica, does not list transaction, or lacks local transactions", async () => {
    const tx = { source: "primary" as DatasourceKey }
    expect((await refusal(select("eventual", [replica("r", undefined)], tx))).reason).toBe("transaction-source-unavailable")
    expect((await refusal(select("eventual", [primary("other")], tx))).reason).toBe("transaction-source-unavailable")
    expect((await refusal(select("strong", [primary("primary", { ...primaryCaps, readConsistency: ["strong"] })], tx))).reason).toBe("transaction-source-unavailable")
    expect((await refusal(select("strong", [replica("primary", undefined)], tx))).reason).toBe("transaction-source-unavailable")
  })
})

describe("read source selection token", () => {
  const issue = () => select("strong", [primary()])
  it("is issued by selectReadSource, frozen, and recognized", async () => {
    const selection = await issue()
    expect(isReadSourceSelection(selection)).toBe(true)
    expect(Object.isFrozen(selection)).toBe(true)
    expect(() => assertReadSourceSelection(selection)).not.toThrow()
  })
  it("is not forgeable by a literal, a spread copy, a JSON round trip, a clone or a cast", async () => {
    const selection = await issue()
    const forged: unknown[] = [
      { source: "primary", requested: "strong", effective: "strong", topology: "primary", promoted: false, fellBackToPrimary: false, selectedAtMs: NOW },
      { ...selection },
      JSON.parse(JSON.stringify(selection)),
      structuredClone(selection),
      Object.assign(Object.create(null), selection),
      Object.create(selection),
      null, undefined, "strong", 1, [],
    ]
    for (const candidate of forged) {
      expect(isReadSourceSelection(candidate)).toBe(false)
      expect(() => assertReadSourceSelection(candidate)).toThrow(/not issued by core/)
    }
  })
  it("does not transfer: a selection for one source is not another", async () => {
    const a = await select("strong", [primary("a")])
    const b = await select("strong", [primary("b")])
    expect(a).not.toBe(b)
    expect(a.source).toBe("a")
  })
})

describe("repository read gate", () => {
  const gate = (declaration: ReadConsistencyDeclaration, source = DEFAULT_REPOSITORY_READ_SOURCE, inTransaction = false) =>
    assertRepositoryReadConsistency(declaration, source, { inTransaction, clock })
  it("keeps today's default: strong only", async () => {
    await gate("strong")
    for (const declaration of ["eventual", "session", bounded(1)] as ReadConsistencyDeclaration[]) {
      expect((await refusal(gate(declaration))).reason).toBe("source-not-proven")
    }
    await expect(gate("eventual")).rejects.toThrow('Read refused: consistency "eventual" is not proven for the selected datasource (source-not-proven), and a read never degrades to a weaker class. Fix: bind a datasource that proves this class (a primary proves strong, session and eventual), or declare a class the bound datasources prove.')
  })
  it("returns what served the read: the topology, the class proven, and the lag proven for a bounded-stale read", async () => {
    expect(await gate("strong", primaryReadSource())).toEqual({ topology: "primary", effective: "strong", fellBackToPrimary: false })
    expect(await gate(bounded(10), primaryReadSource())).toEqual({ topology: "primary", effective: "bounded-stale", lagMs: 0, fellBackToPrimary: false })
    expect(await gate("strong", primaryReadSource(), true)).toEqual({ topology: "primary", effective: "transaction", fellBackToPrimary: false })
    const replica = replicaReadSource(lagOf(reading(40, 10)))
    expect(await gate("eventual", replica)).toEqual({ topology: "replica", effective: "eventual", fellBackToPrimary: false })
    expect(await gate(bounded(100), replica)).toEqual({ topology: "replica", effective: "bounded-stale", lagMs: 50, fellBackToPrimary: false })
    expect(Object.isFrozen(await gate("strong", primaryReadSource()))).toBe(true)
  })
  it("reports a selection as a frozen value that carries no source name", async () => {
    const selection = await select(bounded(100), [replica("replica-a", lagOf(reading(5))), primary()])
    const report = reportReadSourceSelection(selection)
    expect(report).toEqual({ topology: "replica", effective: "bounded-stale", lagMs: 5, fellBackToPrimary: false })
    expect(Object.isFrozen(report)).toBe(true)
    expect(JSON.stringify(report)).not.toContain("replica-a")
    const fell = reportReadSourceSelection(await select(bounded(1, true), [replica("replica-a", lagOf(reading(500))), primary()]))
    expect(fell).toEqual({ topology: "primary", effective: "bounded-stale", lagMs: 0, fellBackToPrimary: true })
    expect(reportReadSourceSelection(await select("strong", [primary()]))).toEqual({ topology: "primary", effective: "strong", fellBackToPrimary: false })
  })
  it("refuses transaction outside a transaction, whatever the source proves", async () => {
    expect((await refusal(gate("transaction", primaryReadSource()))).reason).toBe("no-transaction")
  })
  it("a primary read source proves every class but transaction", async () => {
    for (const declaration of ["strong", "session", "eventual", bounded(0)] as ReadConsistencyDeclaration[]) await gate(declaration, primaryReadSource())
  })
  it("inside a transaction a primary serves every class, promoted", async () => {
    for (const declaration of ["strong", "session", "eventual", "transaction", bounded(0)] as ReadConsistencyDeclaration[]) await gate(declaration, DEFAULT_REPOSITORY_READ_SOURCE, true)
  })
  it("inside a transaction a replica refuses every class", async () => {
    const source = replicaReadSource(lagOf(reading(0)))
    for (const declaration of ["eventual", "transaction", bounded(100)] as ReadConsistencyDeclaration[]) {
      expect((await refusal(gate(declaration, source, true))).reason).toBe("transaction-source-unavailable")
    }
  })
  it("a replica proves eventual, and bounded-stale only within the bound", async () => {
    await gate("eventual", replicaReadSource(lagOf({ kind: "unknown" })))
    await gate(bounded(500), replicaReadSource(lagOf(reading(500))))
    expect((await refusal(gate(bounded(499), replicaReadSource(lagOf(reading(500)))))).reason).toBe("lag-exceeded")
    expect((await refusal(gate(bounded(499), replicaReadSource(lagOf({ kind: "unknown" }))))).reason).toBe("lag-unknown")
    expect((await refusal(gate("strong", replicaReadSource(lagOf(reading(0)))))).reason).toBe("source-not-proven")
  })
  it("ignores fallbackToPrimary: a repository has no primary to fall back to", async () => {
    expect((await refusal(gate(bounded(1, true), replicaReadSource(lagOf(reading(9)))))).reason).toBe("lag-exceeded")
  })
  it("validates the read source it is given", () => {
    expect(assertRepositoryReadSource(undefined)).toBe(DEFAULT_REPOSITORY_READ_SOURCE)
    expect(() => assertRepositoryReadSource({ topology: "primary", proves: ["transaction"] })).toThrow('Repository read source refused: it lists transaction, which only a real operation transaction can prove. Fix: remove transaction from proves.')
    expect(() => assertRepositoryReadSource({ topology: "replica", proves: ["strong"] })).toThrow(/replica cannot prove strong/)
    expect(() => assertRepositoryReadSource({ topology: "replica", proves: ["bounded-stale"] })).toThrow(/lag port/)
    expect(() => assertRepositoryReadSource({ topology: "primary", proves: ["nope" as never] })).toThrow(/unknown class/)
    expect(() => assertRepositoryReadSource({ topology: "primary", proves: "strong" as never })).toThrow('Repository read source refused: it is not an object with a proves list. Fix: pass { proves: [...], topology } describing the repository datasource.')
    expect(() => assertRepositoryReadSource(null as never)).toThrow('Repository read source refused: it is not an object with a proves list. Fix: pass { proves: [...], topology } describing the repository datasource.')
    expect(() => assertRepositoryReadSource({ topology: "mirror" as never, proves: [] })).toThrow(/primary or replica/)
    expect(assertRepositoryReadSource(primaryReadSource())).toEqual(primaryReadSource())
  })
  it("the shipped read sources are frozen", () => {
    expect(Object.isFrozen(primaryReadSource())).toBe(true)
    expect(Object.isFrozen(primaryReadSource().proves)).toBe(true)
    expect(Object.isFrozen(replicaReadSource(lagOf(reading(0))))).toBe(true)
    expect(Object.isFrozen(DEFAULT_REPOSITORY_READ_SOURCE.proves)).toBe(true)
  })
  it("rejects a malformed declaration before consulting the source", async () => {
    await expect(gate("bounded-stale" as never)).rejects.toThrow('Read consistency declaration refused: it is neither a known class nor a well-formed bounded-stale object. Fix: use strong, session, eventual or transaction, or { class: "bounded-stale", maxLagMs: <integer>, fallbackToPrimary?: boolean }.')
  })
})
