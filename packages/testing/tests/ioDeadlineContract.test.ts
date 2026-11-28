import { vi } from "vitest"
import type { JobStore } from "@xonava/core/execution"
import type { ScheduleStore } from "@xonava/core/execution"
import type { WorkflowStore } from "@xonava/core/workflow"
import { runIoDeadlineContractTests } from "../src/index"

// An in-memory store that answers like an empty database: the contract proves the guard, not the store.
const jobStore = {
  capabilities: { reserveStart: true, atomicTerminalHistory: false },
  enqueue: vi.fn(), getById: vi.fn(async () => null), getByCorrelationId: vi.fn(async () => []), getLatestPriorScheduleExecution: vi.fn(async () => null), getByIdempotencyKey: vi.fn(async () => null),
  claimDue: vi.fn(async () => []), start: vi.fn(), renewLease: vi.fn(), markSucceeded: vi.fn(), markRetrying: vi.fn(), markFailed: vi.fn(), release: vi.fn(), cancel: vi.fn(),
  findPending: vi.fn(async () => []), countWithoutAuthority: vi.fn(async () => 0),
} as unknown as JobStore
const scheduleStore = { claimDueSchedules: vi.fn(async () => []), advanceSchedule: vi.fn(), releaseSchedule: vi.fn(), renewScheduleLease: vi.fn() } as unknown as ScheduleStore
const workflowStore = {
  start: vi.fn(), get: vi.fn(async () => null), claimDue: vi.fn(async () => []), countWithoutAuthority: vi.fn(async () => 0), assertLease: vi.fn(), renewLease: vi.fn(), commit: vi.fn(), deliverSignal: vi.fn(), cancel: vi.fn(),
} as unknown as WorkflowStore

runIoDeadlineContractTests("in-memory stores", { jobStore, scheduleStore, workflowStore })
