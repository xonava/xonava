import { describe, expect, it } from "vitest"
import { runOperation } from "../operationPipeline"
import { createOperationContext as createStrictOperationContext } from "../operationContext"
import type { OperationDefinition, StandardMutationOperationDefinition } from "../operationDefinition"
import type { InteractiveTransactionProvider, PersistenceProvider } from "../../persistence/provider"

// These tests exercise pipeline mechanics, not mutation authority: their authorizers allow without a plan, so
// they opt out of the strict default (strict authority is covered by mutationAuthorityPlan.test.ts).
const createOperationContext: typeof createStrictOperationContext = (args) => createStrictOperationContext({ requireMutationPlan: false, ...args })

/**
 * The `abort-parent` invariant (docs/spec/operations.md, "Nested atomicity"):
 * a nested operation never opens its own transaction and never commits on its
 * own. Any failure of a nested operation aborts the whole root transaction,
 * whether or not an enclosing handler catches the error.
 */
const capabilities = { interactiveTransactions: true, atomicBatch: false, returningInsert: true, readSessions: false, jsonQueries: true, exactDecimal: true, persistentConnection: true }
const runtimeCapabilities = { deferredExecution: true } as never
const allow = { authorize: async () => ({ allowed: true }) }

/** Writes are buffered per transaction and become durable only when that transaction commits. */
function recordingProvider() {
  const log: string[] = []
  const durable: string[] = []
  let transactions = 0
  const root: InteractiveTransactionProvider = {
    dialect: "test", capabilities: capabilities as InteractiveTransactionProvider["capabilities"],
    repository: (() => { throw new Error("unused") }) as PersistenceProvider["repository"],
    runInTransaction: async (work) => {
      const id = ++transactions
      const pending: string[] = []
      log.push(`tx${id} begin`)
      const scoped = { ...root, write: (value: string) => { pending.push(value) } }
      try {
        const result = await work(scoped as never)
        durable.push(...pending)
        log.push(`tx${id} commit`)
        return result
      } catch (error) {
        log.push(`tx${id} rollback`)
        throw error
      }
    },
  }
  const count = (event: string) => log.filter((entry) => entry.endsWith(event)).length
  return { root, log, durable, begins: () => count("begin"), commits: () => count("commit"), rollbacks: () => count("rollback") }
}

const write = (persistence: unknown, value: string) => (persistence as { write(value: string): void }).write(value)
const mutation = <I, R>(definition: StandardMutationOperationDefinition<I, R>): OperationDefinition<I, R> => definition

interface Node { readonly name: string; readonly fail?: boolean; readonly catches?: boolean; readonly child?: Node }

/** Builds a chain of nested operations; each writes its own row, then invokes its child. */
function chain(node: Node, afterCommit: string[]): OperationDefinition<Record<string, never>, string> {
  return mutation<Record<string, never>, string>({
    key: node.name, kind: "mutation", idempotency: { mode: "forbidden" }, authorization: allow, atomicity: { kind: "standard", mode: "required" },
    execute: async ({ operation }) => {
      write(operation.persistence, node.name)
      if (node.child) {
        const invoked = operation.invoke(chain(node.child, afterCommit), {})
        if (node.catches) await invoked.catch(() => undefined)
        else await invoked
      }
      if (node.fail) throw new Error(`${node.name} failed`)
      return node.name
    },
    afterCommit: async () => { afterCommit.push(node.name) },
  })
}

async function run(provider: ReturnType<typeof recordingProvider>, definition: OperationDefinition<Record<string, never>, string>) {
  return runOperation({ operation: createOperationContext({ persistence: provider.root, runtimeCapabilities }), definition, input: {} })
}

describe("nested atomicity contract: abort-parent", () => {
  it("fails the parent and commits nothing from parent or child when the child fails", async () => {
    const provider = recordingProvider()
    const afterCommit: string[] = []
    await expect(run(provider, chain({ name: "parent", child: { name: "child", fail: true } }, afterCommit))).rejects.toThrow("child failed")
    expect(provider.durable).toEqual([])
    expect(provider.begins()).toBe(1)
    expect(provider.commits()).toBe(0)
    expect(provider.rollbacks()).toBe(1)
    expect(afterCommit).toEqual([])
  })

  it("still aborts the parent when the parent handler catches the child's error", async () => {
    const provider = recordingProvider()
    const afterCommit: string[] = []
    await expect(run(provider, chain({ name: "parent", catches: true, child: { name: "child", fail: true } }, afterCommit)))
      .rejects.toThrow('Operation parent cannot complete after a nested operation failed, because a failed child always fails its parent. Fix: let the error propagate, or run the child in a savepoint and handle its failure.')
    expect(provider.durable).toEqual([])
    expect(provider.commits()).toBe(0)
    expect(provider.rollbacks()).toBe(1)
    expect(afterCommit).toEqual([])
  })

  it("does not let the parent commit its own earlier or later writes after a caught child failure", async () => {
    const provider = recordingProvider()
    const parent = mutation<Record<string, never>, string>({
      key: "parent", kind: "mutation", idempotency: { mode: "forbidden" }, authorization: allow, atomicity: { kind: "standard", mode: "required" },
      execute: async ({ operation }) => {
        write(operation.persistence, "parent:before")
        await operation.invoke(chain({ name: "child", fail: true }, []), {}).catch(() => undefined)
        write(operation.persistence, "parent:after")
        return "swallowed"
      },
    })
    await expect(run(provider, parent)).rejects.toThrow("after a nested operation failed")
    expect(provider.durable).toEqual([])
  })

  it("never opens its own transaction or commits independently when everything succeeds", async () => {
    const provider = recordingProvider()
    const afterCommit: string[] = []
    await expect(run(provider, chain({ name: "parent", child: { name: "child" } }, afterCommit))).resolves.toBe("parent")
    expect(provider.log).toEqual(["tx1 begin", "tx1 commit"])
    expect(provider.begins()).toBe(1)
    expect(provider.commits()).toBe(1)
    expect(provider.durable).toEqual(["parent", "child"])
    // The child's post-commit work runs only after the parent commits.
    expect(afterCommit.sort()).toEqual(["child", "parent"])
  })

  it("nests three levels deep inside one transaction and commits all rows together", async () => {
    const provider = recordingProvider()
    const afterCommit: string[] = []
    await run(provider, chain({ name: "l1", child: { name: "l2", child: { name: "l3" } } }, afterCommit))
    expect(provider.begins()).toBe(1)
    expect(provider.commits()).toBe(1)
    expect([...provider.durable].sort()).toEqual(["l1", "l2", "l3"])
  })

  it("aborts all three levels when the deepest child fails", async () => {
    const provider = recordingProvider()
    const afterCommit: string[] = []
    await expect(run(provider, chain({ name: "l1", child: { name: "l2", child: { name: "l3", fail: true } } }, afterCommit))).rejects.toThrow("l3 failed")
    expect(provider.durable).toEqual([])
    expect(provider.begins()).toBe(1)
    expect(provider.commits()).toBe(0)
    expect(afterCommit).toEqual([])
  })

  it("aborts the root when the deepest failure is caught at any intermediate level", async () => {
    for (const catcher of ["l1", "l2"] as const) {
      const provider = recordingProvider()
      const afterCommit: string[] = []
      const tree: Node = {
        name: "l1", catches: catcher === "l1",
        child: { name: "l2", catches: catcher === "l2", child: { name: "l3", fail: true } },
      }
      await expect(run(provider, chain(tree, afterCommit))).rejects.toThrow("after a nested operation failed")
      expect(provider.durable).toEqual([])
      expect(provider.commits()).toBe(0)
      expect(provider.rollbacks()).toBe(1)
      expect(afterCommit).toEqual([])
    }
  })

  it("aborts the root when a successful child is followed by a failing sibling", async () => {
    const provider = recordingProvider()
    const parent = mutation<Record<string, never>, string>({
      key: "parent", kind: "mutation", idempotency: { mode: "forbidden" }, authorization: allow, atomicity: { kind: "standard", mode: "required" },
      execute: async ({ operation }) => {
        await operation.invoke(chain({ name: "first" }, []), {})
        await operation.invoke(chain({ name: "second", fail: true }, []), {}).catch(() => undefined)
        return "done"
      },
    })
    await expect(run(provider, parent)).rejects.toThrow("after a nested operation failed")
    expect(provider.durable).toEqual([])
    expect(provider.begins()).toBe(1)
    expect(provider.commits()).toBe(0)
  })
})
