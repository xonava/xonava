import { describe, expect, it } from "vitest"
import { ConfigurationError } from "../../domain/errors"
import {
  DEFAULT_WORKFLOW_SIGNAL_PRUNE_LIMIT, MAX_WORKFLOW_SIGNAL_PRUNE_LIMIT, MIN_WORKFLOW_SIGNAL_RETENTION_MS, WORKFLOW_SIGNAL_CLOSED_REASONS,
  validateWorkflowSignalPrune, workflowSignalClosedReason,
} from "../signalRetention"
import type { WorkflowStatus } from "../types"

describe("workflow signal closing reason", () => {
  it("is terminal for succeeded, failed and compensation_failed, cancelled for cancelled, and none while the instance is live", () => {
    const expected: Record<WorkflowStatus, string | null> = {
      pending: null, running: null, waiting: null, compensating: null, succeeded: "terminal", failed: "terminal", compensation_failed: "terminal", cancelled: "cancelled",
    }
    for (const [status, reason] of Object.entries(expected)) expect(workflowSignalClosedReason(status as WorkflowStatus), status).toBe(reason)
    expect([...WORKFLOW_SIGNAL_CLOSED_REASONS]).toEqual(["terminal", "cancelled"])
    expect(Object.isFrozen(WORKFLOW_SIGNAL_CLOSED_REASONS)).toBe(true)
  })
})

describe("workflow signal prune validation", () => {
  it("accepts the minimum window and defaults the limit", () => {
    expect(MIN_WORKFLOW_SIGNAL_RETENTION_MS).toBe(86_400_000)
    expect(validateWorkflowSignalPrune({ olderThanMs: MIN_WORKFLOW_SIGNAL_RETENTION_MS })).toEqual({ olderThanMs: 86_400_000, limit: DEFAULT_WORKFLOW_SIGNAL_PRUNE_LIMIT })
    expect(validateWorkflowSignalPrune({ olderThanMs: 2 * MIN_WORKFLOW_SIGNAL_RETENTION_MS, limit: MAX_WORKFLOW_SIGNAL_PRUNE_LIMIT })).toEqual({ olderThanMs: 172_800_000, limit: 10_000 })
    expect(validateWorkflowSignalPrune({ olderThanMs: MIN_WORKFLOW_SIGNAL_RETENTION_MS, limit: 1 }).limit).toBe(1)
    expect(Object.isFrozen(validateWorkflowSignalPrune({ olderThanMs: MIN_WORKFLOW_SIGNAL_RETENTION_MS }))).toBe(true)
  })

  it("rejects a window below the minimum or that is not a safe integer, and a limit outside 1..10000", () => {
    for (const olderThanMs of [0, -1, MIN_WORKFLOW_SIGNAL_RETENTION_MS - 1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, Number.MAX_SAFE_INTEGER + 1, undefined as never, "86400000" as never]) {
      expect(() => validateWorkflowSignalPrune({ olderThanMs }), String(olderThanMs)).toThrow(ConfigurationError)
    }
    for (const limit of [0, -1, 1.5, MAX_WORKFLOW_SIGNAL_PRUNE_LIMIT + 1, Number.NaN]) {
      expect(() => validateWorkflowSignalPrune({ olderThanMs: MIN_WORKFLOW_SIGNAL_RETENTION_MS, limit }), String(limit)).toThrow(ConfigurationError)
    }
  })
})
