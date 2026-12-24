import { describe, expect, it } from "vitest"
import { createOperationContext } from "../operationContext"
import { runOperation, runOperationDetailed } from "../operationPipeline"
import type { InteractiveTransactionProvider, PersistenceProvider } from "../../persistence/provider"
import type { ExecutionScopeLabel } from "../../execution/runWithin"

const provider: InteractiveTransactionProvider = {
  dialect: "test",
  capabilities: { interactiveTransactions: true, atomicBatch: false, returningInsert: true, readSessions: false, jsonQueries: true, exactDecimal: true, persistentConnection: true } as InteractiveTransactionProvider["capabilities"],
  repository: (() => { throw new Error("unused") }) as PersistenceProvider["repository"],
  runInTransaction: async (work) => work(provider),
}
const authorization = { authorize: async () => ({ allowed: true }) }

describe("OperationEnvironment.runWithin", () => {
  it("wraps each operation, also an invoked one, in a scope labelled with its key, and changes no result", async () => {
    const events: string[] = []
    const runWithin = <T>(scope: ExecutionScopeLabel, run: () => T): T => { events.push(`enter ${scope.kind} ${scope.key}`); return run() }
    const environment = createOperationContext({ persistence: provider, runtimeCapabilities: { deferredExecution: true } as never, requireMutationPlan: false, strictEffectTyping: false, runWithin })
    const child = { key: "thing.child", kind: "read", exposure: "internal", authorization, execute: async () => { events.push("child"); return 1 } } as const
    const parent = { key: "thing.parent", kind: "read", exposure: "internal", authorization, execute: async ({ operation }: { operation: { invoke(definition: unknown, input: unknown): Promise<unknown> } }) => operation.invoke(child, {}) } as const
    await expect(runOperation({ operation: environment, definition: parent as never, input: {} })).resolves.toBe(1)
    expect(events).toEqual(["enter operation thing.parent", "enter operation thing.child", "child"])
    const failure = new Error("no")
    await expect(runOperationDetailed({ operation: environment, definition: { ...child, execute: async () => { throw failure } } as never, input: {} })).rejects.toBe(failure)
    expect(events.at(-1)).toBe("enter operation thing.child")
  })
})
