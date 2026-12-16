import { describe, expect, it } from "vitest"
import { ConfigurationError, EffectCollectorDisposedError, EffectCollectorDrainedError } from "../../domain"
import { OperationEffectCollector } from "../operationEffectCollector"

describe("OperationEffectCollector lifecycle", () => {
  it("separates pre-commit and deferred effect phases", async () => {
    const collector = new OperationEffectCollector()
    collector.addBestEffortEffect("post", async () => {})

    const preCommit = collector.takePreCommitEffects()
    expect(collector.lifecycleState).toBe("post-commit")
    expect(preCommit.bestEffortEffects).toHaveLength(1)

    collector.addBestEffortEffect("deferred", async () => {})
    expect(collector.takeDeferredEffects().bestEffortEffects).toHaveLength(1)
    expect(collector.lifecycleState).toBe("deferred-taken")
    expect(() => collector.takeDeferredEffects()).toThrow(EffectCollectorDrainedError)
  })

  it("reopens the deferred phase when a post-commit effect registers more work", () => {
    const collector = new OperationEffectCollector()
    collector.takePreCommitEffects()
    collector.addBestEffortEffect("first", async () => {})

    expect(collector.takeDeferredEffects().bestEffortEffects).toHaveLength(1)
    expect(collector.lifecycleState).toBe("deferred-taken")

    collector.addBestEffortEffect("second", async () => {})
    expect(collector.lifecycleState).toBe("post-commit")
    expect(collector.takeDeferredEffects().bestEffortEffects).toHaveLength(1)
  })

  it("rejects drains outside the committed phase and after disposal", () => {
    const collector = new OperationEffectCollector()
    expect(() => collector.takeDeferredEffects()).toThrow(EffectCollectorDisposedError)

    collector.takePreCommitEffects()
    collector.dispose()
    expect(collector.lifecycleState).toBe("disposed")
    expect(() => collector.takeDeferredEffects()).toThrow(EffectCollectorDisposedError)
    expect(() => collector.addBestEffortEffect("late", async () => {})).toThrow(EffectCollectorDisposedError)
  })

  it("covers initial snapshots and idempotent disposal", () => {
    const record = { id: "outbox-1" } as never
    const collector = new OperationEffectCollector({ outboxRecords: [record] })
    expect(collector.outboxRecords).toEqual([record])
    expect(collector.bestEffortEffects).toEqual([])
    expect(collector.bestEffortEffects).toEqual([])
    collector.addOutboxRecord(record)
    expect(collector.outboxRecords).toHaveLength(2)

    collector.dispose()
    collector.dispose()
    expect(collector.isDisposed).toBe(true)
    expect(collector.outboxRecords).toEqual([])
    expect(() => collector.addBestEffortEffect("late", async () => {})).toThrow(EffectCollectorDisposedError)
  })

  it("bounds deferred effect registration across drain cycles", () => {
    const collector = new OperationEffectCollector()
    collector.takePreCommitEffects()
    collector.addBestEffortEffect("first", async () => {})
    for (let index = 0; index < OperationEffectCollector.defaultMaxDeferredEffects - 1; index += 1) {
      collector.addBestEffortEffect(`extra-${index}`, async () => {})
    }
    expect(() => collector.addBestEffortEffect("third", async () => {})).toThrow(ConfigurationError)
    collector.takeDeferredEffects()
    expect(() => collector.addBestEffortEffect("late", async () => {})).toThrow(ConfigurationError)
  })

  it("collects durable effects as pre-commit outbox records", () => {
    const collector = new OperationEffectCollector()
    const record = { id: "durable-1", topic: "events", payload: { ok: true } } as never

    collector.addOutboxRecord(record)

    expect(collector.takePreCommitEffects().outboxRecords).toEqual([record])
  })
})

describe("OperationEffectCollector deferred budget probe", () => {
  it("reports exhaustion exactly at the budget and recovers when effects are taken", () => {
    const collector = new OperationEffectCollector()
    for (let i = 0; i < OperationEffectCollector.defaultMaxDeferredEffects - 1; i++) collector.addBestEffortEffect(`e${i}`, async () => {})
    expect(collector.deferredBudgetExhausted).toBe(false)
    collector.addBestEffortEffect("last", async () => {})
    expect(collector.deferredBudgetExhausted).toBe(true)
    expect(() => collector.addBestEffortEffect("over", async () => {})).toThrow(ConfigurationError)
    collector.takePreCommitEffects()
    expect(collector.deferredBudgetExhausted).toBe(false)
  })
})

describe("mark and rewindTo (savepoints)", () => {
  const record = (id: string) => ({ id }) as never
  const noop = async (): Promise<void> => undefined

  it("drops the outbox records and deferred effects staged after the mark and keeps the earlier ones", () => {
    const collector = new OperationEffectCollector()
    collector.addOutboxRecord(record("a"))
    collector.addBestEffortEffect("one", noop)
    const mark = collector.mark()
    collector.addOutboxRecord(record("b"))
    collector.addBestEffortEffect("two", noop)
    collector.addBestEffortEffect("three", noop)
    collector.rewindTo(mark)
    expect(collector.outboxRecords.map((r) => r.id)).toEqual(["a"])
    expect(collector.bestEffortEffects.map((e) => e.name)).toEqual(["one"])
  })

  it("releases the dropped effects' share of the deferred budget", () => {
    const collector = new OperationEffectCollector()
    const mark = collector.mark()
    for (let i = 0; i < OperationEffectCollector.defaultMaxDeferredEffects; i += 1) collector.addBestEffortEffect(`e${i}`, noop)
    expect(collector.deferredBudgetExhausted).toBe(true)
    collector.rewindTo(mark)
    expect(collector.deferredBudgetExhausted).toBe(false)
    expect(collector.bestEffortEffects).toEqual([])
  })

  it("nests: rewinding an outer mark drops what an inner mark kept", () => {
    const collector = new OperationEffectCollector()
    const outer = collector.mark()
    collector.addBestEffortEffect("outer", noop)
    const inner = collector.mark()
    collector.addBestEffortEffect("inner", noop)
    collector.rewindTo(inner)
    expect(collector.bestEffortEffects.map((e) => e.name)).toEqual(["outer"])
    collector.rewindTo(outer)
    expect(collector.bestEffortEffects).toEqual([])
  })

  it("refuses a mark that is ahead of the collector (rewound twice or foreign) and any use after the pre-commit phase", () => {
    const collector = new OperationEffectCollector()
    const mark = collector.mark()
    collector.addBestEffortEffect("x", noop)
    const later = collector.mark()
    collector.rewindTo(mark)
    expect(() => collector.rewindTo(later)).toThrow(ConfigurationError)
    collector.takePreCommitEffects()
    expect(() => collector.mark()).toThrow()
    expect(() => collector.rewindTo(mark)).toThrow()
    const disposed = new OperationEffectCollector()
    disposed.dispose()
    expect(() => disposed.mark()).toThrow()
  })
})

describe("mark and rewindTo accounting", () => {
  const noop = async (): Promise<void> => undefined
  const max = OperationEffectCollector.defaultMaxDeferredEffects

  it("releases exactly the dropped share: the effects before the mark keep theirs", () => {
    const collector = new OperationEffectCollector()
    for (let i = 0; i < 3; i += 1) collector.addBestEffortEffect(`keep${i}`, noop)
    const mark = collector.mark()
    for (let i = 0; i < 4; i += 1) collector.addBestEffortEffect(`drop${i}`, noop)
    collector.rewindTo(mark)
    // 3 kept: exactly max - 3 more fit, one more is over budget.
    for (let i = 0; i < max - 3; i += 1) collector.addBestEffortEffect(`more${i}`, noop)
    expect(collector.deferredBudgetExhausted).toBe(true)
    expect(() => collector.addBestEffortEffect("over", noop)).toThrow()
  })

  it("refuses a mark with more outbox records than the collector holds, naming the reason", () => {
    const collector = new OperationEffectCollector()
    const empty = collector.mark()
    collector.addOutboxRecord({ id: "a" } as never)
    const withRecord = collector.mark()
    collector.rewindTo(empty)
    expect(() => collector.rewindTo(withRecord)).toThrow('Savepoint rewind refused: the mark was already rewound or belongs to another collector, so effects could be dropped twice. Fix: rewind each savepoint mark once, on the collector that created it.')
    expect(collector.outboxRecords).toEqual([])
  })

  it("refuses a mark with more deferred effects than the collector holds", () => {
    const collector = new OperationEffectCollector()
    const empty = collector.mark()
    collector.addBestEffortEffect("a", noop)
    const withEffect = collector.mark()
    collector.rewindTo(empty)
    expect(() => collector.rewindTo(withEffect)).toThrow(ConfigurationError)
  })
})
