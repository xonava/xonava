import type { AtomicBatchItem, PersistenceProvider } from "../persistence/provider"
import type { OutboxRecord } from "../events/durability/outbox"
import type { PostCommitContext } from "./operationContext"
import { ConfigurationError, EffectCollectorDisposedError, EffectCollectorDrainedError } from "../domain/errors"

/** A durable commit obligation that must participate in the business commit boundary. */
export interface CommitMarkerEntry {
  name: string
  /** Pre-batch ownership fence, run by non-transactional (atomic-batch) pipelines before commit. */
  fence?: (persistence: PersistenceProvider) => Promise<void>
  /** In-transaction commit hook, run by transactional pipelines immediately before commit. */
  commit?: (result: unknown, persistence: PersistenceProvider) => Promise<void>
  /** Self-contained atomic-batch item persisted atomically with business commands. */
  batchItem?: (result: unknown) => AtomicBatchItem<unknown> | undefined | Promise<AtomicBatchItem<unknown> | undefined>
  /** Framework-built semantic commands appended to a semantic batch after plan constraint (never to an opaque one). */
  commands?: (result: unknown) => readonly import("../persistence/atomicBatchCommands").AtomicBatchCommand[] | Promise<readonly import("../persistence/atomicBatchCommands").AtomicBatchCommand[]>
}

export interface BestEffortEffectEntry {
  name: string
  execute: (operation?: PostCommitContext) => Promise<void>
}

export interface OperationEffectState {
  outboxRecords: OutboxRecord[]
  bestEffortEffects: BestEffortEffectEntry[]
}

export interface OperationEffectStateWithCommitMarkers extends OperationEffectState {
  commitMarkers: CommitMarkerEntry[]
}

/** A position in a collector's staged state; see `OperationEffectCollector.mark`. */
export interface EffectCollectorMark {
  readonly outboxRecords: number
  readonly bestEffortEffects: number
}

export type EffectCollectorState = "pre-commit" | "post-commit" | "deferred-taken" | "disposed"

export class OperationEffectCollector {
  static readonly defaultMaxDeferredEffects = 1000
  private readonly effectsState: OperationEffectStateWithCommitMarkers
  private deferredEffectCount: number
  private lifecycle: EffectCollectorState = "pre-commit"
  private readonly disposers: (() => void)[] = []

  constructor(initial?: Partial<OperationEffectStateWithCommitMarkers>) {
    this.effectsState = {
      outboxRecords: [...(initial?.outboxRecords ?? [])],
      bestEffortEffects: [...(initial?.bestEffortEffects ?? [])],
      commitMarkers: [...(initial?.commitMarkers ?? [])],
    }
    this.deferredEffectCount = this.effectsState.bestEffortEffects.length
    if (this.deferredEffectCount > OperationEffectCollector.defaultMaxDeferredEffects) {
      throw new ConfigurationError("Deferred effect budget exceeded: the effects carried into this run are more than the budget allows. Fix: register fewer deferred effects, or raise the deferred effect budget.")
    }
  }

  get isDisposed(): boolean {
    return this.lifecycle === "disposed"
  }

  get lifecycleState(): EffectCollectorState {
    return this.lifecycle
  }

  /** True when one more deferred effect would exceed the budget. */
  get deferredBudgetExhausted(): boolean {
    return this.deferredEffectCount >= OperationEffectCollector.defaultMaxDeferredEffects
  }

  get outboxRecords(): OutboxRecord[] {
    return [...this.effectsState.outboxRecords]
  }

  get bestEffortEffects(): BestEffortEffectEntry[] {
    return [...this.effectsState.bestEffortEffects]
  }

  get commitMarkers(): CommitMarkerEntry[] {
    return [...this.effectsState.commitMarkers]
  }

  registerCommitMarker(entry: CommitMarkerEntry): void {
    this.assertPreCommit()
    this.register(() => this.effectsState.commitMarkers.push(entry))
  }

  addOutboxRecord(record: OutboxRecord): void {
    this.assertPreCommit()
    this.register(() => this.effectsState.outboxRecords.push(record))
  }

  addBestEffortEffect(name: string, execute: (operation?: PostCommitContext) => Promise<void>): void {
    this.registerDeferred(() => this.effectsState.bestEffortEffects.push({ name, execute }))
  }

  /**
   * Marks the current end of the staged outbox records and deferred effects. `rewindTo` drops everything staged after the
   * mark, for a savepoint that failed: those records and effects are never persisted and never run. The mark is only valid for
   * this collector while it is still `pre-commit`.
   */
  mark(): EffectCollectorMark {
    this.assertPreCommit()
    return Object.freeze({ outboxRecords: this.effectsState.outboxRecords.length, bestEffortEffects: this.effectsState.bestEffortEffects.length })
  }

  /** Drops the outbox records and deferred effects staged since `mark`, and releases their share of the deferred budget. */
  rewindTo(mark: EffectCollectorMark): void {
    this.assertPreCommit()
    if (mark.outboxRecords > this.effectsState.outboxRecords.length || mark.bestEffortEffects > this.effectsState.bestEffortEffects.length) {
      throw new ConfigurationError("Savepoint rewind refused: the mark was already rewound or belongs to another collector, so effects could be dropped twice. Fix: rewind each savepoint mark once, on the collector that created it.")
    }
    this.effectsState.outboxRecords.length = mark.outboxRecords
    const dropped = this.effectsState.bestEffortEffects.length - mark.bestEffortEffects
    this.effectsState.bestEffortEffects.length = mark.bestEffortEffects
    this.deferredEffectCount -= dropped
  }

  /**
   * Closes durable registration. The returned best-effort effects no longer
   * count against the deferred budget, so handing them back through
   * `restoreDeferredEffects` after commit cannot exceed it.
   */
  takePreCommitEffects(): OperationEffectState {
    if (this.lifecycle !== "pre-commit") {
      throw new EffectCollectorDisposedError("Pre-commit effects have already been taken.")
    }
    const drained: OperationEffectState = {
      outboxRecords: this.effectsState.outboxRecords.splice(0),
      bestEffortEffects: this.effectsState.bestEffortEffects.splice(0),
    }
    this.deferredEffectCount -= drained.bestEffortEffects.length
    this.lifecycle = "post-commit"
    return drained
  }

  /**
   * Re-queues effects taken by `takePreCommitEffects` once the business commit
   * has happened. They were admitted (capability and budget) when first
   * registered, so this never throws for budget reasons: post-commit code must
   * not turn a committed operation into an error.
   */
  restoreDeferredEffects(effects: readonly BestEffortEffectEntry[]): void {
    if (this.lifecycle === "disposed") {
      throw new EffectCollectorDisposedError("Operation run has been disposed; late effect registration is not allowed.")
    }
    if (effects.length === 0) return
    if (this.lifecycle === "deferred-taken") this.lifecycle = "post-commit"
    this.deferredEffectCount += effects.length
    this.effectsState.bestEffortEffects.unshift(...effects)
  }

  /** Runs `disposer` when the run is disposed (immediately if it already is). */
  onDispose(disposer: () => void): void {
    if (this.lifecycle === "disposed") { disposer(); return }
    this.disposers.push(disposer)
  }

  takeDeferredEffects(): OperationEffectState {
    if (this.lifecycle === "deferred-taken") {
      throw new EffectCollectorDrainedError("Deferred effects have already been taken; register another effect before draining again.")
    }
    if (this.lifecycle !== "post-commit") {
      throw new EffectCollectorDisposedError("Deferred effects can only be taken after the operation has committed.")
    }
    const drained = {
      outboxRecords: [],
      bestEffortEffects: this.effectsState.bestEffortEffects.splice(0),
    }
    this.lifecycle = "deferred-taken"
    return drained
  }

  dispose(): void {
    if (this.lifecycle === "disposed") return
    this.effectsState.outboxRecords.length = 0
    this.effectsState.bestEffortEffects.length = 0
    this.lifecycle = "disposed"
    for (const disposer of this.disposers.splice(0)) disposer()
  }

  private register(add: () => void): void {
    if (this.lifecycle === "disposed") {
      throw new EffectCollectorDisposedError("Operation run has been disposed; late effect registration is not allowed.")
    }
    add()
  }

  private registerDeferred(add: () => void): void {
    if (this.lifecycle === "disposed") {
      throw new EffectCollectorDisposedError("Operation run has been disposed; late effect registration is not allowed.")
    }
    if (this.deferredBudgetExhausted) {
      throw new ConfigurationError("Deferred effect budget exceeded: this run already holds the maximum number of deferred effects. Fix: register fewer deferred effects, or raise the deferred effect budget.")
    }
    if (this.lifecycle === "deferred-taken") this.lifecycle = "post-commit"
    this.deferredEffectCount += 1
    add()
  }

  private assertPreCommit(): void {
    if (this.lifecycle !== "pre-commit") {
      throw new EffectCollectorDisposedError("Durable effects can only be registered before commit.")
    }
  }
}
