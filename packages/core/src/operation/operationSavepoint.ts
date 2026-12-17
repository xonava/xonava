import { ConfigurationError, OperationContextInactiveError, UnsupportedCapabilityError } from "../domain/errors"
import { isSavepointRollbackFailure, supportsSavepoints } from "../persistence/savepoint"
import type { AuthorizedExecutionPlan } from "../security/authorizedExecutionPlan"
import { assertExecutionActive } from "./deadline"
import { guardPersistence, trackNestedInvocations, type NestedInvokeFactory } from "./nestedOperationScope"
import { createMutationOperationContext, type MutationOperationContext, type NestedOperationInvoke } from "./operationContext"
import type { OperationEffect, RetrySafeEffect } from "./operationEffect"
import type { InternalOperationRunContext } from "./operationRunContext"

/** What the savepoint machinery of one operation run needs from the pipeline that owns the run. */
export interface SavepointScopeHost {
  readonly operationKey: string
  /** The run on its infrastructure (raw, transaction-scoped) persistence. */
  readonly root: InternalOperationRunContext
  /**
   * The persistence view user code gets for a given raw run: the same chain the root context was built with (joined-scope guard,
   * deadline guard, authorization-plan constraint). Applied again to each savepoint's raw provider, so a step never sees a
   * weaker view than the operation does.
   */
  readonly userView: (raw: InternalOperationRunContext) => InternalOperationRunContext
  readonly plan: AuthorizedExecutionPlan | undefined
  readonly createNestedInvoke: NestedInvokeFactory | undefined
  /** Throws once the parent of a joined run has finished (the enclosing nested scope). */
  readonly enclosingOpen: (() => void) | undefined
}

export interface SavepointScope {
  /** The mutation context for the operation's `execute`, guarded by the root frame. */
  rootContext(userOperation: InternalOperationRunContext, invoke: NestedOperationInvoke | undefined): MutationOperationContext
  /** Throws if a savepoint rollback failed, even when user code swallowed that failure. */
  assertHealthy(): void
  /** The operation's `execute` has ended: every context of this scope is dead from now on. */
  close(): void
}

interface Frame {
  raw: InternalOperationRunContext
  readonly depth: number
  readonly isRoot: boolean
  closed: boolean
  /** Retry-safe effects registered in this frame (and merged from its succeeded children), not yet run. */
  readonly held: RetrySafeEffect[]
}

/**
 * Raw providers that currently have a savepoint running on them. A savepoint owns its connection exclusively until it ends:
 * statements of the enclosing context, of a sibling savepoint or of a joined child would otherwise interleave with it and be
 * kept or dropped with it by the database, not by core. A second savepoint on the same provider is refused, not queued.
 */
const busyProviders = new WeakSet<object>()

export function createSavepointScope(host: SavepointScopeHost): SavepointScope {
  let fatal: Error | undefined
  let closed = false
  const root: Frame = { raw: host.root, depth: 0, isRoot: true, closed: false, held: [] }

  /** The frame (and every scope enclosing it) is still alive. Says nothing about whether a child savepoint is running. */
  const assertFrameOpen = (frame: Frame): void => {
    if (fatal !== undefined) throw new OperationContextInactiveError("A savepoint could not be rolled back; the operation's transaction can no longer be used.")
    if (closed || frame.closed) throw new OperationContextInactiveError("This operation context is no longer active: its savepoint has ended.")
    host.enclosingOpen?.()
  }

  /** The frame is open and is the innermost one: no savepoint is running on its provider. */
  const assertFrameActive = (frame: Frame): void => {
    assertFrameOpen(frame)
    if (busyProviders.has(frame.raw.persistence)) throw new OperationContextInactiveError("A savepoint of this transaction is running; only the context it handed to its step may be used until it ends.")
  }

  const contextFor = (frame: Frame, userOperation: InternalOperationRunContext, invoke: NestedOperationInvoke | undefined): MutationOperationContext => {
    const guardedOperation = userOperation.withPersistence(guardPersistence(userOperation.persistence, () => assertFrameActive(frame)))
    return createMutationOperationContext(guardedOperation, invoke, host.plan, {
      assertActive: () => assertFrameActive(frame),
      savepoint: (step) => runSavepoint(frame, step),
      ...(frame.isRoot ? {} : { holdRetrySafe: (effect: RetrySafeEffect) => { frame.held.push(effect) } }),
    })
  }

  async function runSavepoint<TResult>(parent: Frame, step: (operation: MutationOperationContext) => Promise<TResult>): Promise<TResult> {
    assertFrameActive(parent)
    const operation = parent.raw
    // Everything below is refused before the first statement: a step that cannot be proven or that has no budget never opens one.
    assertExecutionActive(operation.signal, operation.deadline, operation.services.clock)
    const provider = operation.persistence
    if (!supportsSavepoints(provider)) throw new UnsupportedCapabilityError("The operation's transaction cannot prove savepoints (the provider does not declare transaction.savepoint as proven inside a transaction). Fix: bind a provider that proves savepoints (PostgreSQL or MySQL), or do not use savepoints on this datasource")
    if (operation.nestingDepth + 1 > operation.executionBudget.maxNestingDepth) throw new ConfigurationError(`Savepoint refused: nesting depth exceeds the execution budget of ${operation.executionBudget.maxNestingDepth}. Fix: flatten the nested savepoints, or raise executionBudget.maxNestingDepth.`)
    if (typeof step !== "function") throw new TypeError("savepoint requires a step function")

    const mark = operation.effects.mark()
    busyProviders.add(provider)
    let frame: Frame | undefined
    try {
      const result = await provider.runInSavepoint(async (scoped) => {
        const raw = operation.withSavepoint(scoped)
        const created: Frame = { raw, depth: parent.depth + 1, isRoot: false, closed: false, held: [] }
        frame = created
        const tracker = trackNestedInvocations(raw, host.createNestedInvoke, { joinTransaction: true, readOnly: false }, () => assertFrameOpen(created))
        try {
          const value = await step(contextFor(created, host.userView(raw), tracker.invoke))
          tracker.assertSettled(host.operationKey)
          assertExecutionActive(operation.signal, operation.deadline, operation.services.clock)
          // The outermost step runs the retry-safe effects of the whole subtree before the savepoint is released, so a failing
          // effect rolls the savepoint back like any other failure of the step. A nested step hands them to its parent.
          if (parent.isRoot) await runHeld(operation, [...created.held])
          return value
        } catch (error) {
          await tracker.abandon()
          throw error
        } finally {
          tracker.close()
          created.closed = true
        }
      }, { io: { signal: operation.signal, deadline: operation.deadline } })
      if (!parent.isRoot && frame !== undefined) parent.held.push(...frame.held)
      return result
    } catch (error) {
      if (frame !== undefined) frame.closed = true
      // The step failed (or its savepoint could not be released): nothing it staged survives. A collector that is no longer
      // pre-commit belongs to a run that is already over; there is nothing left to drop.
      if (operation.effects.lifecycleState === "pre-commit") operation.effects.rewindTo(mark)
      if (isSavepointRollbackFailure(error)) fatal = error
      throw error
    } finally {
      busyProviders.delete(provider)
    }
  }

  return {
    rootContext: (userOperation, invoke) => contextFor(root, userOperation, invoke),
    assertHealthy: () => { if (fatal !== undefined) throw fatal },
    close: () => { closed = true },
  }
}

async function runHeld(operation: InternalOperationRunContext, effects: readonly OperationEffect[]): Promise<void> {
  for (const effect of effects) await operation.addEffect(effect)
}
