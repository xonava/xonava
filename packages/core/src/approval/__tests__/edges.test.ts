import { describe, expect, it } from "vitest"
import { createOperation } from "../../operation/createOperation"
import { consumeApplyGrant, issueApplyGrant } from "../../operation/applyGrant"

import { APPROVAL_DECISION_ENTITY, APPROVAL_ENTITY, approvalRetentionPrune, createApprovalService } from ".."
import { createMemory } from "./memory"

const approval = {
  requiredApprovals: 1, expiresInMs: 1, definitionVersion: 1, input: { parseAsync: async (value: unknown) => value, parse: (value: unknown) => value },
  capture: async () => ({ resourceType: "r", resourceId: "1", version: 1 }),
}
const standard = {
  key: "edge.run", kind: "mutation", idempotency: { mode: "required" }, authorization: { authorize: async () => ({ allowed: true }) },
  atomicity: { kind: "standard", mode: "required" }, execute: async () => null,
}
const define = (config: unknown, extra: object = {}) => () => createOperation({ ...standard, approval: config, ...extra } as never)

describe("approval declarations", () => {
  it.each([
    [null, "is not an object"], [[], "is not an object"], [5, "is not an object"],
    [{ ...approval, surprise: 1 }, 'unknown setting "surprise"'],
    [{ ...approval, requiredApprovals: 0 }, "requiredApprovals must be a whole number from 1 to 10"],
    [{ ...approval, requiredApprovals: 11 }, "requiredApprovals must be"],
    [{ ...approval, requiredApprovals: "2" }, "requiredApprovals must be"],
    [{ ...approval, expiresInMs: 0 }, "expiresInMs must be a positive whole number"],
    [{ ...approval, expiresInMs: 1.5 }, "expiresInMs must be"],
    [{ ...approval, definitionVersion: 0 }, "definitionVersion must be a positive whole number"],
    [{ ...approval, definitionVersion: "1" }, "definitionVersion must be"],
    [{ ...approval, capture: undefined }, "has no capture function"],
    [{ ...approval, input: undefined }, "has no input schema"],
    [{ ...approval, input: {} }, "has no input schema"],
    [{ ...approval, separationOfDuties: 1 }, "separationOfDuties is not a function"],
    [{ ...approval, batchGuard: 1 }, "batchGuard is not a function"],
    [{ ...approval, writes: {} }, "writes is not a list"],
  ])("refuses %j: %s", (config, message) => {
    expect(define(config)).toThrow(message)
  })

  it("accepts the limits, every known setting, and a computed count", () => {
    for (const config of [approval, { ...approval, requiredApprovals: 10 }, { ...approval, requiredApprovals: () => 99 }, { ...approval, separationOfDuties: () => true, batchGuard: () => [], writes: [] }]) expect(define(config)).not.toThrow()
  })

  it("refuses a read, and a batch without semantic commands or a guard", () => {
    expect(define(approval, { kind: "read", idempotency: { mode: "forbidden" } })).toThrow()
    const prepare = () => ({ commands: [], result: null })
    expect(define(approval, { atomicBatch: { prepare } })).toThrow("needs semantic commands")
    expect(define(approval, { atomicBatch: { commands: "semantic", prepare } })).toThrow("without batchGuard")
    expect(define({ ...approval, batchGuard: () => [] }, { atomicBatch: { commands: "semantic", prepare } })).not.toThrow()
    const batch = { atomicity: { kind: "atomic-batch" }, execute: undefined, prepare }
    expect(define(approval, batch)).toThrow("needs semantic commands")
    expect(define(approval, { ...batch, commands: "semantic" })).toThrow("without batchGuard")
  })
})

describe("apply grant", () => {
  const issue = () => issueApplyGrant({ operationKey: "edge.run", tenantId: "t", inputDigest: "d", approvalId: "a", precondition: async () => undefined, guard: [], commit: {} } as never)
  const expected = { operationKey: "edge.run", tenantId: "t", inputDigest: () => "d" }

  it("is frozen, bound to its operation, tenant and input, and consumed once", () => {
    const grant = issue()
    expect(Object.isFrozen(grant)).toBe(true)
    for (const other of [{ operationKey: "other" }, { tenantId: "u" }, { tenantId: undefined }, { inputDigest: () => "e" }]) expect(() => consumeApplyGrant(grant, { ...expected, ...other })).toThrow("requires approval and cannot run directly. Fix:")
    for (const forged of [undefined, null, "grant", 1, { ...grant }]) expect(() => consumeApplyGrant(forged, expected)).toThrow("requires approval")
    expect(consumeApplyGrant(grant, expected)).toBe(grant)
    expect(() => consumeApplyGrant(grant, expected)).toThrow("requires approval")
  })
})

describe("retention", () => {
  const NOW = 10_000
  const seed = async (rows: readonly [string, string, number, number | null][]) => {
    const memory = createMemory()
    for (const [id, status, expiresAtMs, closedAtMs] of rows) {
      await memory.persistence.repository(APPROVAL_ENTITY).insert({ id, status, expiresAtMs, closedAtMs } as never)
      await memory.persistence.repository(APPROVAL_DECISION_ENTITY).insert({ id: `d-${id}`, approvalId: id } as never)
    }
    return { memory, ids: (table: string) => memory.rows(table).map((row) => row.id).sort() }
  }

  it("refuses options it cannot honour", () => {
    const persistence = createMemory().persistence
    for (const olderThanMs of [0, 1.5, Number.NaN]) expect(() => approvalRetentionPrune(persistence, { olderThanMs })).toThrow("olderThanMs must be a positive whole number")
    for (const limit of [0, 91, 1.5]) expect(() => approvalRetentionPrune(persistence, { olderThanMs: 1, limit })).toThrow("limit must be from 1 to 90")
    expect(approvalRetentionPrune(persistence, { olderThanMs: 1 })).toMatchObject({ name: "approvals", limit: 90 })
    expect(approvalRetentionPrune(persistence, { olderThanMs: 1, limit: 1, name: "held" })).toMatchObject({ name: "held", limit: 1 })
    expect(approvalRetentionPrune(persistence, { olderThanMs: 1, limit: 90 }).limit).toBe(90)
  })

  it("deletes closed and expired proposals older than the cutoff, with their decisions, and nothing live", async () => {
    const { memory, ids } = await seed([
      ["rejected", "rejected", 99_999, 100], ["withdrawn", "withdrawn", 99_999, 100], ["applied", "applied", 99_999, 100], ["at-cutoff", "applied", 99_999, 9_000],
      ["expired-pending", "pending", 100, null], ["expired-approved", "approved", 100, null], ["live", "pending", 99_999, null], ["live-approved", "approved", 9_000, null],
    ])
    const prune = approvalRetentionPrune(memory.persistence, { olderThanMs: 1_000, now: () => NOW })
    expect(await prune.run(90)).toEqual({ deleted: 5 })
    expect(ids("approvals")).toEqual(["at-cutoff", "live", "live-approved"])
    expect(ids("approval_decisions")).toEqual(["d-at-cutoff", "d-live", "d-live-approved"])
    expect(await prune.run(90)).toEqual({ deleted: 0 })
  })

  it("stays within the batch across both queries", async () => {
    const { memory, ids } = await seed([["a", "applied", 100, 100], ["b", "pending", 100, null], ["c", "pending", 100, null]])
    const prune = approvalRetentionPrune(memory.persistence, { olderThanMs: 1, now: () => NOW })
    expect(await prune.run(2)).toEqual({ deleted: 2 })
    expect(ids("approvals")).toHaveLength(1)
  })
})

describe("service options", () => {
  const options = { operations: [createOperation({ ...standard, approval } as never).definition], authorize: () => true, resolveIdentity: () => null }
  it("bounds the held payload", () => {
    for (const maxPayloadBytes of [0, 1.5, 1_000_001]) expect(() => createApprovalService({ ...options, maxPayloadBytes })).toThrow("maxPayloadBytes must be a whole number from 1 to 1000000")
    for (const maxPayloadBytes of [1, 1_000_000]) expect(() => createApprovalService({ ...options, maxPayloadBytes })).not.toThrow()
  })
})
