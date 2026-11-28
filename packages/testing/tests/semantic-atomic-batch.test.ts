import { describe, expect, it } from "vitest"
import { ValidationError } from "@xonava/core/domain"
import { insertCommand, updateCommand, type AtomicBatchCommand } from "@xonava/core/persistence"
import { SEMANTIC_BATCH_CONTRACT_ENTITY, SEMANTIC_BATCH_TYPED_ENTITY, createInMemorySemanticBatchProvider, runSemanticAtomicBatchContractTests, runSemanticAtomicBatchTypedTests } from "../src/index"

const entity = SEMANTIC_BATCH_CONTRACT_ENTITY

runSemanticAtomicBatchContractTests("in-memory reference provider", {
  createHarness: () => {
    const provider = createInMemorySemanticBatchProvider()
    return {
      provider,
      seed: async (rows) => { provider.seed(entity.name, rows) },
      readRows: async () => provider.rows(entity.name).sort((a, b) => String(a.id).localeCompare(String(b.id))),
      readAuditIds: async () => provider.committed().audit.map((record) => (record as { id: string }).id),
    }
  },
})

describe("in-memory semantic batch provider", () => {
  it("re-validates every command and counts only executions that passed validation", async () => {
    const provider = createInMemorySemanticBatchProvider()
    provider.seed(entity.name, [{ id: "a", status: "open", ownerId: "u1", version: 1 }])
    const command = updateCommand({ entity, id: "a", values: { status: "x" } })
    const mutated = { ...command, kind: "truncate" } as unknown as AtomicBatchCommand
    await expect(provider.executeSemanticAtomicBatch([mutated])).rejects.toBeInstanceOf(ValidationError)
    expect(provider.executions).toBe(0)
    await provider.executeSemanticAtomicBatch([command])
    expect(provider.executions).toBe(1)
  })

  it("requires a primary key on insert and defaults the version", async () => {
    const provider = createInMemorySemanticBatchProvider()
    await expect(provider.executeSemanticAtomicBatch([insertCommand({ entity, values: { status: "x" } })])).rejects.toBeInstanceOf(ValidationError)
    await provider.executeSemanticAtomicBatch([insertCommand({ entity, values: { id: "z", status: "x" } })])
    expect(provider.rows(entity.name)).toEqual([{ id: "z", status: "x", version: 1 }])
  })

  it("has no repository", () => {
    expect(() => createInMemorySemanticBatchProvider().repository({} as never)).toThrow(/no repository/)
  })
})

const typed = SEMANTIC_BATCH_TYPED_ENTITY
runSemanticAtomicBatchTypedTests("in-memory reference provider", {
  createHarness: () => {
    const provider = createInMemorySemanticBatchProvider()
    return {
      provider,
      seed: async (rows) => { provider.seed(typed.name, rows) },
      readRows: async () => provider.rows(typed.name).sort((a, b) => String(a.id).localeCompare(String(b.id))),
      readAuditIds: async () => provider.committed().audit.map((record) => (record as { id: string }).id),
    }
  },
})
