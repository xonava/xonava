import { expect, it } from "vitest"
import { ConfigurationError, type ExecutionScopeId } from "@xonava/core/domain"
import { reconstructAsOf, type TemporalHistoryStore, type TemporalResource, type TemporalRetentionPort } from "@xonava/core/temporal"
import { sequencePeriod, type SequenceRetentionPort, type SequenceStore } from "@xonava/core/sequence"

/**
 * Temporal history and sequence period retention on a real database. The temporal prune keeps, per resource, the newest snapshot older than the
 * window and everything after it, so a reconstruction at or after that snapshot is identical before and after (a differential against the
 * unpruned history); a resource without a snapshot older than the window is untouched. The sequence prune deletes closed periods of one sequence
 * and nothing else (other sequences, the current period, the periods kept).
 */
export interface HistoryRetentionHarness {
  readonly temporal: TemporalHistoryStore<Record<string, unknown>> & TemporalRetentionPort
  readonly sequences: SequenceStore & SequenceRetentionPort
  /** The revision numbers and snapshot revision numbers of one resource, read with SQL independent of the adapter. */
  history(resource: TemporalResource): Promise<{ revisions: number[]; snapshots: number[] }>
  /** The periods stored for one sequence name (all scopes), sorted. */
  periods(name: string): Promise<string[]>
}

const DAY = 24 * 60 * 60 * 1000
const WINDOW = 5 * DAY

export function registerHistoryRetentionTests(getHarness: () => HistoryRetentionHarness, prefix: string): void {
  const scopeId = `${prefix}-scope` as ExecutionScopeId
  const resource = (entityId: string): TemporalResource => ({ scopeId, entityType: "doc", entityId })
  const ago = (days: number) => new Date(Date.now() - days * DAY)

  /** Appends `count` revisions (created, then updated) at the given ages in days (oldest first), returning nothing. */
  async function build(temporal: HistoryRetentionHarness["temporal"], target: TemporalResource, ages: readonly number[]): Promise<void> {
    for (const [index, age] of ages.entries()) {
      await temporal.append({ ...target, occurredAt: ago(age), kind: index === 0 ? "created" : "updated", state: { n: index + 1, entity: target.entityId } })
    }
  }

  it("deletes the revisions a snapshot makes unreachable and older snapshots, and reconstructs identically at and after the floor", async () => {
    const { temporal, history } = getHarness()
    const target = resource("floor")
    await build(temporal, target, [10, 9, 8, 3, 2, 1])
    await temporal.saveSnapshot({ ...target, revision: 2, occurredAt: ago(9), state: { n: 2, entity: "floor" } })
    await temporal.saveSnapshot({ ...target, revision: 3, occurredAt: ago(8), state: { n: 3, entity: "floor" } })
    await temporal.saveSnapshot({ ...target, revision: 5, occurredAt: ago(2), state: { n: 5, entity: "floor" } })
    const probes = [ago(7.5), ago(4), ago(2.5), ago(1.5), new Date()]
    const before = await Promise.all(probes.map((asOf) => reconstructAsOf(temporal, target, asOf)))
    const result = await temporal.prune({ olderThanMs: WINDOW })
    expect(result.deleted).toBeGreaterThanOrEqual(4)
    expect(await history(target)).toEqual({ revisions: [4, 5, 6], snapshots: [3, 5] })
    const after = await Promise.all(probes.map((asOf) => reconstructAsOf(temporal, target, asOf)))
    expect(after).toEqual(before)
    expect((await temporal.prune({ olderThanMs: WINDOW })).deleted).toBe(0)
  })

  it("leaves a resource without a snapshot older than the window untouched", async () => {
    const { temporal, history } = getHarness()
    const none = resource("no-snapshot"), recent = resource("recent-snapshot")
    await build(temporal, none, [20, 19, 18])
    await build(temporal, recent, [20, 19, 1])
    await temporal.saveSnapshot({ ...recent, revision: 3, occurredAt: ago(1), state: { n: 3, entity: "recent-snapshot" } })
    await temporal.prune({ olderThanMs: WINDOW })
    expect(await history(none)).toEqual({ revisions: [1, 2, 3], snapshots: [] })
    expect(await history(recent)).toEqual({ revisions: [1, 2, 3], snapshots: [3] })
  })

  it("stops at the limit, keeps appending afterwards, and takes the rest on the next call", async () => {
    const { temporal, history } = getHarness()
    const target = resource("limit")
    await build(temporal, target, [30, 29, 28, 27, 26, 25])
    await temporal.saveSnapshot({ ...target, revision: 6, occurredAt: ago(25), state: { n: 6, entity: "limit" } })
    const first = await temporal.prune({ olderThanMs: WINDOW, limit: 2 })
    expect(first.deleted).toBe(2)
    expect((await history(target)).revisions).toHaveLength(4)
    await temporal.append({ ...target, occurredAt: new Date(), kind: "updated", state: { n: 7, entity: "limit" } })
    for (let call = 0; call < 5; call++) await temporal.prune({ olderThanMs: WINDOW, limit: 2 })
    expect(await history(target)).toEqual({ revisions: [7], snapshots: [6] })
  })

  it("refuses a window under the minimum and a bad limit, deleting nothing", async () => {
    const { temporal } = getHarness()
    for (const olderThanMs of [DAY - 1, 0, -1, 1.5, Number.NaN]) await expect(temporal.prune({ olderThanMs })).rejects.toBeInstanceOf(ConfigurationError)
    for (const limit of [0, -1, 1.5, 10_001]) await expect(temporal.prune({ olderThanMs: WINDOW, limit })).rejects.toBeInstanceOf(ConfigurationError)
  })

  it("deletes the closed periods of one sequence and keeps the current period, the kept periods and other sequences", async () => {
    const { sequences, periods } = getHarness()
    const name = `${prefix}-inv`, other = `${prefix}-other`
    const month = (offset: number) => sequencePeriod("month", new Date(Date.UTC(2026, 11 - offset, 15)), "UTC")
    for (const period of [month(5), month(4), month(2), month(1), month(0)]) await sequences.next(scopeId, name, period)
    await sequences.next(scopeId, name, month(3))
    await sequences.next(scopeId, other, month(5))
    const result = await sequences.prune({ name, beforePeriod: month(1), limit: 100 })
    expect(result.deleted).toBe(4)
    expect(await periods(name)).toEqual([month(1), month(0)])
    expect(await periods(other)).toEqual([month(5)])
    expect((await sequences.prune({ name, beforePeriod: month(1), limit: 100 })).deleted).toBe(0)
    // A pruned period restarts at 1 when it is allocated again, which is why the runner prune keeps the last periods.
    expect(await sequences.next(scopeId, name, month(5))).toBe(1)
    expect(await sequences.next(scopeId, name, month(0))).toBe(2)
  })

  it("stops a sequence prune at the limit and refuses a malformed request", async () => {
    const { sequences, periods } = getHarness()
    const name = `${prefix}-limit-seq`
    for (let month = 1; month <= 6; month++) await sequences.next(scopeId, name, `2020-${String(month).padStart(2, "0")}`)
    expect((await sequences.prune({ name, beforePeriod: "2021-01", limit: 4 })).deleted).toBe(4)
    expect((await periods(name)).length).toBe(2)
    for (const beforePeriod of ["", "all", "2021-1", "21", "2021/01"]) await expect(sequences.prune({ name, beforePeriod })).rejects.toBeInstanceOf(ConfigurationError)
    await expect(sequences.prune({ name: "", beforePeriod: "2021" })).rejects.toBeInstanceOf(ConfigurationError)
    await expect(sequences.prune({ name, beforePeriod: "2021", limit: 0 })).rejects.toBeInstanceOf(ConfigurationError)
    expect((await periods(name)).length).toBe(2)
  })
}
