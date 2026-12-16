import { describe, expect, it } from "vitest"
import { encodeExecutionScopeId, ConfigurationError, ForbiddenError, type Principal, type RequestContext, EffectNotDeferrableError, OperationContextInactiveError, PersistenceError, UnsupportedCapabilityError, UntypedEffectError } from "../../domain"
import { createOperationContext as createStrictOperationContext, type MutationOperationContext } from "../operationContext"
import { runOperation } from "../operationPipeline"
import { commitOnlyEffect, retrySafeEffect } from "../operationEffect"
import type { StandardMutationOperationDefinition } from "../operationDefinition"
import { createAuthorizedExecutionPlan } from "../../security"
import { fakeSavepointProvider, read, write, type FakeSavepointOptions } from "./savepointTestProvider"

// Pipeline mechanics only: authorizers allow without a plan (the plan is covered at the end of this file).
const createOperationContext: typeof createStrictOperationContext = (args) => createStrictOperationContext({ requireMutationPlan: false, ...args })
const runtimeCapabilities = { deferredExecution: true } as never
const allow = { authorize: async () => ({ allowed: true }) }
const declared = { kind: "standard", mode: "required", savepoints: true } as const

type Execute<R> = (args: { operation: MutationOperationContext; input: unknown }) => Promise<R>
let counter = 0
function definition<R>(execute: Execute<R>, extra: Partial<StandardMutationOperationDefinition<unknown, R>> = {}): StandardMutationOperationDefinition<unknown, R> {
  return { key: `sp-${++counter}`, kind: "mutation", idempotency: { mode: "forbidden" }, authorization: allow, atomicity: declared, execute: execute as never, ...extra } as StandardMutationOperationDefinition<unknown, R>
}
function run<R>(provider: ReturnType<typeof fakeSavepointProvider>, execute: Execute<R>, extra: Partial<StandardMutationOperationDefinition<unknown, R>> = {}, environment: Partial<Parameters<typeof createOperationContext>[0]> = {}) {
  return runOperation({ operation: createOperationContext({ persistence: provider.root, runtimeCapabilities, ...environment }), definition: definition(execute, extra), input: {} })
}
const platform = { kind: "platform", platformKey: "p" } as const
const outbox = (type: string) => ({ kind: "internal", type, version: 1, tenantId: null, scope: platform, scopeId: encodeExecutionScopeId(platform), aggregateType: "t", aggregateId: type, payload: {}, idempotencyKey: type }) as never
const fail = (message: string) => async (): Promise<never> => { throw new Error(message) }

describe("a step that succeeds", () => {
  it("joins the parent: its writes commit with the operation, in order", async () => {
    const provider = fakeSavepointProvider()
    const result = await run(provider, async ({ operation }) => {
      write(operation.persistence, "before")
      const value = await operation.savepoint(async (step) => { write(step.persistence, "inside"); return 42 })
      write(operation.persistence, "after")
      return value
    })
    expect(result).toBe(42)
    expect(provider.committed).toEqual(["before", "inside", "after"])
    expect(provider.log).toEqual(["tx1 begin", "tx1 write before", "tx1 savepoint 1", "tx1 write inside", "tx1 release 1", "tx1 write after", "tx1 commit"])
  })
})

describe("a step that throws", () => {
  it("drops its writes, rethrows its own error and lets the operation continue and commit", async () => {
    const provider = fakeSavepointProvider()
    const boom = new Error("step failed")
    const caught: unknown[] = []
    const result = await run(provider, async ({ operation }) => {
      write(operation.persistence, "before")
      try { await operation.savepoint(async (step) => { write(step.persistence, "dropped"); throw boom }) } catch (error) { caught.push(error) }
      write(operation.persistence, "after")
      return "done"
    })
    expect(result).toBe("done")
    expect(caught).toEqual([boom])
    expect(caught[0]).toBe(boom)
    expect(provider.committed).toEqual(["before", "after"])
    expect(provider.log).toContain("tx1 rollback to 1")
  })

  it("fails the operation, and rolls it all back, when the caller does not catch the step's error", async () => {
    const provider = fakeSavepointProvider()
    await expect(run(provider, async ({ operation }) => { write(operation.persistence, "before"); await operation.savepoint(fail("uncaught")) })).rejects.toThrow("uncaught")
    expect(provider.committed).toEqual([])
    expect(provider.log.at(-1)).toBe("tx1 rollback")
  })

  it("drops the step when its release fails, never reporting a lost step as successful", async () => {
    const provider = fakeSavepointProvider({ failReleaseOf: 1 })
    const result = await run(provider, async ({ operation }) => {
      const outcome = await operation.savepoint(async (step) => { write(step.persistence, "lost"); await step.addEffect(commitOnlyEffect({ name: "lost-effect", run: async () => { throw new Error("must not run") } })) }).then(() => "ok", (error: Error) => error.message)
      write(operation.persistence, "kept")
      return outcome
    })
    expect(result).toBe("release 1 failed")
    expect(provider.committed).toEqual(["kept"])
  })

  it("drops nested steps exactly as deep as the failure: an inner step that succeeded is dropped with the outer step that failed", async () => {
    const provider = fakeSavepointProvider()
    await run(provider, async ({ operation }) => {
      write(operation.persistence, "root")
      await operation.savepoint(async (outer) => {
        write(outer.persistence, "outer")
        await outer.savepoint(async (inner) => { write(inner.persistence, "inner") })
        throw new Error("outer failed")
      }).catch(() => undefined)
      await operation.savepoint(async (outer) => {
        write(outer.persistence, "kept-outer")
        await outer.savepoint(async (inner) => { write(inner.persistence, "dropped-inner"); throw new Error("inner failed") }).catch(() => undefined)
        await outer.savepoint(async (inner) => { write(inner.persistence, "kept-inner") })
      })
    })
    expect(provider.committed).toEqual(["root", "kept-outer", "kept-inner"])
  })
})

describe("effects, outbox records and nested operations follow the step", () => {
  const ran: string[] = []
  const note = (name: string) => async () => { ran.push(name) }

  it("never runs a dropped commit-only or retry-safe effect and runs a kept one once, retry-safe before the commit and commit-only after", async () => {
    ran.length = 0
    const provider = fakeSavepointProvider()
    await run(provider, async ({ operation }) => {
      await operation.addEffect(retrySafeEffect({ name: "root-retry-safe", run: async () => { ran.push("root-retry-safe"); provider.log.push("effect root-retry-safe") } }))
      await operation.savepoint(async (step) => {
        await step.addEffect(commitOnlyEffect({ name: "dropped-commit-only", run: note("dropped-commit-only") }))
        await step.addEffect(retrySafeEffect({ name: "dropped-retry-safe", run: note("dropped-retry-safe") }))
        throw new Error("drop")
      }).catch(() => undefined)
      await operation.savepoint(async (step) => {
        await step.addEffect(commitOnlyEffect({ name: "kept-commit-only", run: async () => { ran.push("kept-commit-only"); provider.log.push("effect kept-commit-only") } }))
        await step.addEffect(retrySafeEffect({ name: "kept-retry-safe", run: async () => { ran.push("kept-retry-safe"); provider.log.push("effect kept-retry-safe") } }))
        // Held, not run: the step has not succeeded yet.
        expect(ran).not.toContain("kept-retry-safe")
      })
    })
    expect(ran).toEqual(["root-retry-safe", "kept-retry-safe", "kept-commit-only"])
    const log = provider.log
    expect(log.indexOf("effect kept-retry-safe")).toBeLessThan(log.indexOf("tx1 release 2"))
    expect(log.indexOf("effect kept-commit-only")).toBeGreaterThan(log.indexOf("tx1 commit"))
  })

  it("runs the retry-safe effects of nested steps when the outermost step succeeds, and none of them when it fails", async () => {
    ran.length = 0
    const provider = fakeSavepointProvider()
    await run(provider, async ({ operation }) => {
      await operation.savepoint(async (outer) => {
        await outer.addEffect(retrySafeEffect({ name: "a", run: note("outer-a") }))
        await outer.savepoint(async (inner) => { await inner.addEffect(retrySafeEffect({ name: "b", run: note("inner-b") })) })
        await outer.addEffect(retrySafeEffect({ name: "c", run: note("outer-c") }))
      })
      await operation.savepoint(async (outer) => {
        await outer.savepoint(async (inner) => { await inner.addEffect(retrySafeEffect({ name: "d", run: note("dropped-inner-d") })) })
        throw new Error("outer failed")
      }).catch(() => undefined)
    })
    expect(ran).toEqual(["outer-a", "inner-b", "outer-c"])
  })

  it("rolls the step back when one of its held retry-safe effects fails, and does not run the later ones", async () => {
    ran.length = 0
    const provider = fakeSavepointProvider()
    const outcome = await run(provider, async ({ operation }) => {
      const error = await operation.savepoint(async (step) => {
        write(step.persistence, "dropped")
        await step.addEffect(retrySafeEffect({ name: "first", run: note("first") }))
        await step.addEffect(retrySafeEffect({ name: "second", run: fail("effect failed") }))
        await step.addEffect(retrySafeEffect({ name: "third", run: note("third") }))
      }).then(() => undefined, (e: Error) => e.message)
      return error
    })
    expect(outcome).toBe("effect failed")
    expect(ran).toEqual(["first"])
    expect(provider.committed).toEqual([])
  })

  it("keeps the typing rules inside a step: an untyped effect is refused", async () => {
    const provider = fakeSavepointProvider()
    await run(provider, async ({ operation }) => {
      await operation.savepoint(async (step) => {
        await expect(step.addEffect({ effectKind: "retry-safe", name: "forged", run: async () => undefined } as never)).rejects.toBeInstanceOf(UntypedEffectError)
        expect(() => step.addBestEffortEffect("untyped", async () => undefined)).toThrow(UntypedEffectError)
      })
    })
  })

  it("drops the outbox records of a failed step and persists those of a kept one, once", async () => {
    const provider = fakeSavepointProvider()
    const appended: string[] = []
    const record = outbox
    await run(provider, async ({ operation }) => {
      operation.addDurableEffect({ name: "root", outbox: record("root") })
      await operation.savepoint(async (step) => { step.addDurableEffect({ name: "dropped", outbox: record("dropped") }); throw new Error("drop") }).catch(() => undefined)
      await operation.savepoint(async (step) => { step.addDurableEffect({ name: "kept", outbox: record("kept") }) })
    }, { outbox: { required: true } }, { outboxSinkFactory: { create: () => ({ append: async (item) => { appended.push(item.type) } }) } })
    expect(appended).toEqual(["root", "kept"])
  })

  it("drops the audit record and outbox records of a nested operation invoked in a failed step, and keeps those of a kept one", async () => {
    const provider = fakeSavepointProvider()
    const audited: string[] = []
    const child = (name: string, willFail: boolean) => definition(async ({ operation }) => {
      write(operation.persistence, `child:${name}`)
      operation.addDurableEffect({ name, outbox: outbox(name) })
      if (willFail) throw new Error("child failed")
      return name
    }, { key: `child-${name}`, atomicity: { kind: "standard", mode: "required" }, outbox: { required: true } })
    const invoke = (operation: MutationOperationContext, name: string, willFail = false) => operation.invoke(child(name, willFail) as never, {} as never)
    await run(provider, async ({ operation }) => {
      await operation.savepoint(async (step) => { await invoke(step, "dropped-child"); throw new Error("drop the child with its step") }).catch(() => undefined)
      // The child's own failure fails only the step; the operation continues because the step's error is caught outside it.
      await operation.savepoint(async (step) => { await invoke(step, "failing-child", true) }).catch(() => undefined)
      await operation.savepoint(async (step) => { await invoke(step, "kept-child") })
    }, {}, {
      outboxSinkFactory: { create: (persistence) => ({ append: async (item) => { write(persistence, `outbox:${item.type}`); audited.push(item.type) } }) },
    })
    expect(provider.committed).toEqual(["child:kept-child", "outbox:kept-child"])
    // The dropped child's outbox row was written inside its savepoint and rolled back with it.
    expect(audited).toContain("dropped-child")
  })

  it("holds the deferred-effect budget across steps: dropped effects release theirs, kept ones keep it", async () => {
    const provider = fakeSavepointProvider()
    const register = (context: MutationOperationContext, count: number) => Promise.all(Array.from({ length: count }, (_, index) => context.addEffect(commitOnlyEffect({ name: `e${index}`, run: async () => undefined }))))
    await run(provider, async ({ operation }) => {
      await operation.savepoint(async (step) => { await register(step, 900); throw new Error("drop 900") }).catch(() => undefined)
      await operation.savepoint(async (step) => { await register(step, 600) })
      await operation.savepoint(async (step) => {
        await expect(register(step, 401)).rejects.toBeInstanceOf(EffectNotDeferrableError)
      })
    })
  })
})

describe("refused before any I/O", () => {
  it("refuses a savepoint in an operation that did not declare atomicity.savepoints", async () => {
    const provider = fakeSavepointProvider()
    await run(provider, async ({ operation }) => {
      await expect(operation.savepoint(async () => "never")).rejects.toBeInstanceOf(ConfigurationError)
      await expect(operation.savepoint(async () => "never")).rejects.toThrow(/declare atomicity\.savepoints/)
    }, { atomicity: { kind: "standard", mode: "required" } })
    expect(provider.log.filter((line) => line.includes("savepoint"))).toEqual([])
  })

  it("refuses the whole operation on a provider that does not declare transaction.savepoint, before authorization and any I/O", async () => {
    const provider = fakeSavepointProvider({ claim: false })
    let authorized = false
    await expect(run(provider, async () => "never", { authorization: { authorize: async () => { authorized = true; return { allowed: true } } } })).rejects.toBeInstanceOf(UnsupportedCapabilityError)
    expect(authorized).toBe(false)
    expect(provider.log).toEqual([])
  })

  it("refuses a step on a transaction whose provider declares the capability but implements no runInSavepoint", async () => {
    const provider = fakeSavepointProvider({ method: false })
    await run(provider, async ({ operation }) => {
      await expect(operation.savepoint(async () => "never")).rejects.toBeInstanceOf(UnsupportedCapabilityError)
    })
    expect(provider.log).toEqual(["tx1 begin", "tx1 commit"])
  })

  it("refuses a savepoint after the operation has committed or failed", async () => {
    const provider = fakeSavepointProvider()
    let leaked: MutationOperationContext | undefined
    await run(provider, async ({ operation }) => { leaked = operation })
    const before = provider.log.length
    await expect(leaked!.savepoint(async () => "never")).rejects.toBeInstanceOf(OperationContextInactiveError)
    expect(() => leaked!.persistence.dialect).toThrow(OperationContextInactiveError)
    expect(provider.log).toHaveLength(before)
  })

  it("refuses a savepoint when the run is already aborted or past its deadline", async () => {
    const provider = fakeSavepointProvider()
    const controller = new AbortController()
    await expect(run(provider, async ({ operation }) => {
      controller.abort()
      await operation.savepoint(async () => "never")
    }, {}, { signal: controller.signal })).rejects.toThrow()
    expect(provider.log.some((line) => line.includes("savepoint"))).toBe(false)
  })

  it("validates the declaration: mutations with required atomicity only, and no atomic-batch fallback", async () => {
    const provider = fakeSavepointProvider()
    const attempt = (extra: object) => run(provider, async () => "x", extra as never)
    await expect(attempt({ atomicity: { kind: "standard", mode: "preferred", savepoints: true } })).rejects.toBeInstanceOf(ConfigurationError)
    await expect(attempt({ atomicity: { kind: "standard", mode: "required", savepoints: "yes" } })).rejects.toThrow(/savepoints must be a boolean/)
    await expect(attempt({ atomicBatch: { prepare: async () => ({ commands: [] }) } })).rejects.toBeInstanceOf(ConfigurationError)
    await expect(attempt({ kind: "read", exposure: "internal" })).rejects.toBeInstanceOf(ConfigurationError)
    expect(provider.log).toEqual([])
  })

  it("refuses nesting deeper than the shared maxNestingDepth budget before opening the savepoint", async () => {
    const provider = fakeSavepointProvider()
    await run(provider, async ({ operation }) => {
      await operation.savepoint(async (one) => {
        await one.savepoint(async (two) => {
          const before = provider.log.length
          await expect(two.savepoint(async () => "never")).rejects.toBeInstanceOf(ConfigurationError)
          expect(provider.log).toHaveLength(before)
        })
      })
    }, {}, { executionBudget: { maxNestingDepth: 2, maxDurationMs: 30_000 } })
  })
})

describe("adversarial use of contexts", () => {
  it("refuses every use of the parent context while its step runs, before any I/O", async () => {
    const provider = fakeSavepointProvider()
    await run(provider, async ({ operation }) => {
      await operation.savepoint(async () => {
        const before = provider.log.length
        expect(() => write(operation.persistence, "parent-in-child")).toThrow(OperationContextInactiveError)
        expect(() => read(operation.persistence)).toThrow(OperationContextInactiveError)
        expect(() => operation.addDurableEffect({ name: "x", outbox: {} as never })).toThrow(OperationContextInactiveError)
        expect(() => operation.addBestEffortEffect("x", async () => undefined)).toThrow(OperationContextInactiveError)
        await expect(operation.addEffect(commitOnlyEffect({ name: "x", run: async () => undefined }))).rejects.toBeInstanceOf(OperationContextInactiveError)
        await expect(operation.addEffect(retrySafeEffect({ name: "x", run: async () => undefined }))).rejects.toBeInstanceOf(OperationContextInactiveError)
        await expect(operation.savepoint(async () => "never")).rejects.toBeInstanceOf(OperationContextInactiveError)
        await expect(operation.invoke(definition(async () => 1) as never, {} as never)).rejects.toBeInstanceOf(OperationContextInactiveError)
        expect(provider.log).toHaveLength(before)
      })
      // Afterwards the parent is active again.
      write(operation.persistence, "parent-after")
    })
    expect(provider.committed).toEqual(["parent-after"])
  })

  it("refuses a handle whose step has ended: persistence, repositories, effects and a spread copy", async () => {
    const provider = fakeSavepointProvider()
    await run(provider, async ({ operation }) => {
      let ended: MutationOperationContext | undefined
      await operation.savepoint(async (step) => { ended = step })
      const copy = { ...ended! }
      const before = provider.log.length
      expect(() => write(ended!.persistence, "late")).toThrow(OperationContextInactiveError)
      expect(() => write(copy.persistence, "late copy")).toThrow(OperationContextInactiveError)
      await expect(copy.addEffect(commitOnlyEffect({ name: "late", run: async () => undefined }))).rejects.toBeInstanceOf(OperationContextInactiveError)
      await expect(ended!.savepoint(async () => "never")).rejects.toBeInstanceOf(OperationContextInactiveError)
      expect(provider.log).toHaveLength(before)
    })
    expect(provider.committed).toEqual([])
  })

  it("refuses the handle of a step that failed, and a persistence reference taken inside it", async () => {
    const provider = fakeSavepointProvider()
    await run(provider, async ({ operation }) => {
      let stale: MutationOperationContext | undefined
      let persistence: unknown
      await operation.savepoint(async (step) => { stale = step; persistence = step.persistence; throw new Error("drop") }).catch(() => undefined)
      expect(() => write(persistence, "late")).toThrow(OperationContextInactiveError)
      expect(() => write(stale!.persistence, "late")).toThrow(OperationContextInactiveError)
    })
    expect(provider.committed).toEqual([])
  })

  it("refuses a savepoint that runs concurrently with another one on the same transaction instead of interleaving them", async () => {
    const provider = fakeSavepointProvider()
    let release!: () => void
    const gate = new Promise<void>((resolve) => { release = resolve })
    const outcome = await run(provider, async ({ operation }) => {
      const first = operation.savepoint(async (step) => { await gate; write(step.persistence, "first") })
      const second = operation.savepoint(async (step) => { write(step.persistence, "second") })
      const refused = await second.then(() => "ran", (error: unknown) => error)
      release()
      await first
      return refused
    })
    expect(outcome).toBeInstanceOf(OperationContextInactiveError)
    expect(provider.committed).toEqual(["first"])
  })

  it("refuses a sibling step context used while another step of the same parent runs", async () => {
    const provider = fakeSavepointProvider()
    await run(provider, async ({ operation }) => {
      let first: MutationOperationContext | undefined
      await operation.savepoint(async (step) => { first = step })
      await operation.savepoint(async () => {
        expect(() => write(first!.persistence, "sibling")).toThrow(OperationContextInactiveError)
      })
    })
    expect(provider.committed).toEqual([])
  })

  it("does not expose the provider's own runInSavepoint to user code, so effects cannot be left behind by a rolled-back write", async () => {
    const provider = fakeSavepointProvider()
    await run(provider, async ({ operation }) => {
      expect(typeof (operation.persistence as unknown as { runInSavepoint?: unknown }).runInSavepoint).toBe("undefined")
      await operation.savepoint(async (step) => {
        expect(typeof (step.persistence as unknown as { runInSavepoint?: unknown }).runInSavepoint).toBe("undefined")
      })
    })
  })

  it("treats only a core-made rollback failure as fatal: a look-alike error is an ordinary step failure", async () => {
    const provider = fakeSavepointProvider()
    const lookAlike = new PersistenceError("The savepoint could not be rolled back; the operation's transaction can no longer be used", undefined, "deadlock")
    await run(provider, async ({ operation }) => {
      await operation.savepoint(async () => { throw lookAlike }).catch(() => undefined)
      write(operation.persistence, "continues")
    })
    expect(provider.committed).toEqual(["continues"])
  })

  it("ends the operation when a savepoint cannot be rolled back, even if the caller swallows the error and keeps going", async () => {
    const provider = fakeSavepointProvider({ failRollbackOf: 1 })
    const error = await run(provider, async ({ operation }) => {
      await operation.savepoint(async (step) => { write(step.persistence, "x"); throw new Error("step failed") }).catch(() => undefined)
      expect(() => write(operation.persistence, "after")).toThrow(OperationContextInactiveError)
      return "swallowed"
    }).then(() => undefined, (e: unknown) => e)
    expect(error).toBeInstanceOf(PersistenceError)
    expect((error as PersistenceError).classification).toBe("deadlock")
    expect(provider.committed).toEqual([])
    expect(provider.log.at(-1)).toBe("tx1 rollback")
  })

  it("cannot be handed a savepoint by a forged function: a savepoint step must be a function", async () => {
    const provider = fakeSavepointProvider()
    await run(provider, async ({ operation }) => {
      await expect(operation.savepoint({ run: async () => 1 } as never)).rejects.toThrow(TypeError)
    })
    expect(provider.log.filter((line) => line.includes("savepoint"))).toEqual([])
  })
})

describe("commit-time state is not part of a step", () => {
  it("still commits adapter commit markers once after a step failed", async () => {
    const provider = fakeSavepointProvider()
    const committedMarkers: string[] = []
    await run(provider, async ({ operation }) => {
      await operation.savepoint(fail("drop")).catch(() => undefined)
    }, {}, { commitMarkers: [{ name: "receipt", commit: async () => { committedMarkers.push("receipt") } }] })
    expect(committedMarkers).toEqual(["receipt"])
  })

  it("runs whole-operation retry with a fresh savepoint state per attempt", async () => {
    const provider = fakeSavepointProvider()
    let attempts = 0
    const ran: string[] = []
    const { RetryablePersistenceError } = await import("../../domain")
    await run(provider, async ({ operation }) => {
      attempts += 1
      await operation.savepoint(async (step) => { await step.addEffect(retrySafeEffect({ name: "r", run: async () => { ran.push(`retry-safe ${attempts}`) } })); await step.addEffect(commitOnlyEffect({ name: "c", run: async () => { ran.push("commit-only") } })) })
      if (attempts === 1) throw new RetryablePersistenceError("deadlock", undefined, "deadlock")
    }, { atomicity: { kind: "standard", mode: "required", savepoints: true, retry: { maxAttempts: 2, on: ["deadlock"], backoff: { initialMs: 0, maxMs: 0, jitter: "none" } } } })
    expect(ran).toEqual(["retry-safe 1", "retry-safe 2", "commit-only"])
  })
})

const principal: Principal = { id: "user-1", kind: "human", authentication: { kind: "authenticated", method: "session", authenticatedAt: "2026-09-10T00:00:00.000Z" } }
const tenant = { kind: "tenant", tenantId: "tenant-1" } as const
const identity = { actor: principal, subject: principal }
function request(operationKey: string): RequestContext {
  return {
    requestId: "request-1", correlationId: "correlation-1", identity, scope: tenant, scopeId: encodeExecutionScopeId(tenant),
    authority: {
      identity, correlationId: "correlation-1",
      grant: {
        grantId: "grant-1", source: { kind: "route", routeKey: operationKey }, target: { scope: tenant, scopeId: encodeExecutionScopeId(tenant) }, purpose: "test", reason: "test", issuedAt: "2026-09-10T00:00:00.000Z",
        policy: { policyKey: "test", policyVersion: 1, policyDigest: "test", evaluatedAt: "2026-09-10T00:00:00.000Z", authorizationModel: "snapshot" }, delegationChain: [], impersonation: { kind: "none" },
      },
    },
    route: { routeKey: operationKey, operationKey, definitionVersion: 1 },
    signal: new AbortController().signal,
  }
}

describe("audit records and authorization plans inside a step", () => {
  it("drops the transactional audit record of a nested operation with its failed step and keeps the one of a kept step", async () => {
    const provider = fakeSavepointProvider()
    const child = (name: string) => definition(async ({ operation }) => { write(operation.persistence, `child:${name}`); return name }, {
      key: `audited-${name}`, atomicity: { kind: "standard", mode: "required" },
      audit: { action: `audit.${name}`, resourceType: "thing", auditGuarantee: "atomic", resolveResourceId: () => name },
    })
    const key = "audited-root"
    await runOperation({
      operation: createOperationContext({ persistence: provider.root, runtimeCapabilities, request: request(key), auditSinkFactory: { create: (persistence) => ({ write: async (record) => { write(persistence, `audit:${record.action}`) } }) } }),
      definition: definition(async ({ operation }) => {
        await operation.savepoint(async (step) => { await step.invoke(child("dropped") as never, {} as never); throw new Error("drop") }).catch(() => undefined)
        await operation.savepoint(async (step) => { await step.invoke(child("kept") as never, {} as never) })
      }, { key }),
      input: {},
    })
    expect(provider.committed).toEqual(["child:kept", "audit:audit.kept"])
    // The dropped one was really written inside its savepoint (it is in the log) and rolled back with it.
    expect(provider.log).toContain("tx1 write audit:audit.dropped")
    expect(provider.log).toContain("tx1 rollback to 1")
  })

  it("applies the operation's authorization plan inside a step: a field the plan does not allow is refused and the step is dropped", async () => {
    const repository = { insert: async (data: unknown) => data, update: async (_id: string, data: unknown) => data, delete: async () => undefined, findById: async () => null, findMany: async () => ({ items: [], total: 0 }) }
    const provider = fakeSavepointProvider({ repository })
    const plan = createAuthorizedExecutionPlan({
      identity, scope: tenant, action: "x", operationKind: "mutation", readableFields: new Set(["status"]), writableFields: new Set(["status"]),
      obligations: [], dynamicFacts: [], policy: { key: "p", version: 1, digest: "d" },
    })
    const key = "planned-root"
    const entity = { name: "record", fields: { id: { type: "string" as const }, status: { type: "string" as const }, secret: { type: "string" as const } } }
    const seen: { inStep?: unknown; outside?: unknown } = {}
    await runOperation({
      operation: createOperationContext({ persistence: provider.root, runtimeCapabilities, request: request(key), requireMutationPlan: true }),
      definition: definition(async ({ operation }) => {
        const inStep = await operation.savepoint(async (step) => {
          await (step.persistence.repository(entity) as unknown as { insert(d: unknown): Promise<unknown> }).insert({ id: "1", secret: "no" })
        }).then(() => "allowed", (error: unknown) => error)
        const outside = await (operation.persistence.repository(entity) as unknown as { insert(d: unknown): Promise<unknown> }).insert({ id: "1", secret: "no" }).then(() => "allowed", (error: unknown) => error)
        seen.inStep = inStep
        seen.outside = outside
      }, { key, authorization: { authorize: async () => ({ allowed: true, plan }) } }),
      input: {},
    })
    // The step is constrained exactly as the operation is.
    expect(seen.inStep).toBeInstanceOf(ForbiddenError)
    expect(seen.outside).toBeInstanceOf(ForbiddenError)
  })
})

describe("refusal details and run state inside a step", () => {
  it("names the reason of each refusal", async () => {
    const provider = fakeSavepointProvider()
    await run(provider, async ({ operation }) => {
      await operation.savepoint(async () => {
        await expect(operation.savepoint(async () => "never")).rejects.toThrow(/savepoint of this transaction is running/)
      })
      await expect(operation.savepoint({} as never)).rejects.toThrow(/requires a step function/)
    })
    const ended = fakeSavepointProvider()
    let leaked: MutationOperationContext | undefined
    await run(ended, async ({ operation }) => { await operation.savepoint(async (step) => { leaked = step }) })
    await expect(leaked!.savepoint(async () => "never")).rejects.toThrow(/no longer active/)
    const unsupported = fakeSavepointProvider({ method: false })
    await run(unsupported, async ({ operation }) => {
      await expect(operation.savepoint(async () => "never")).rejects.toThrow(/cannot prove savepoints/)
    })
    const shallow = fakeSavepointProvider()
    await run(shallow, async ({ operation }) => {
      await operation.savepoint(async (one) => {
        await expect(one.savepoint(async () => "never")).rejects.toThrow('Savepoint refused: nesting depth exceeds the execution budget of 1. Fix: flatten the nested savepoints, or raise executionBudget.maxNestingDepth.')
      })
    }, {}, { executionBudget: { maxNestingDepth: 1, maxDurationMs: 30_000 } })
    const poisoned = fakeSavepointProvider({ failRollbackOf: 1 })
    await run(poisoned, async ({ operation }) => {
      await operation.savepoint(async () => { throw new Error("x") }).catch(() => undefined)
      await expect(operation.savepoint(async () => "never")).rejects.toThrow(/could not be rolled back/)
    }).catch(() => undefined)
  })

  it("refuses with the run's cancellation, not the provider's, when the signal is aborted before the savepoint opens", async () => {
    const provider = fakeSavepointProvider()
    const controller = new AbortController()
    const error = await run(provider, async ({ operation }) => {
      controller.abort()
      await operation.savepoint(async () => "never")
    }, {}, { signal: controller.signal }).then(() => undefined, (e: unknown) => e)
    expect((error as Error).message).not.toBe("aborted before savepoint")
    expect(provider.ios).toEqual([])
  })

  it("hands the provider the run's signal and deadline", async () => {
    const provider = fakeSavepointProvider()
    const controller = new AbortController()
    await run(provider, async ({ operation }) => { await operation.savepoint(async () => undefined) }, {}, { signal: controller.signal })
    expect(provider.ios).toHaveLength(1)
    expect((provider.ios[0] as { signal?: AbortSignal }).signal).toBeDefined()
    expect((provider.ios[0] as { deadline?: unknown }).deadline).toBeDefined()
  })

  it("drops a step whose run was cancelled while it worked, even though the step itself returned", async () => {
    const provider = fakeSavepointProvider()
    const controller = new AbortController()
    await expect(run(provider, async ({ operation }) => {
      await operation.savepoint(async (step) => { write(step.persistence, "late"); controller.abort() })
    }, {}, { signal: controller.signal })).rejects.toThrow()
    expect(provider.committed).toEqual([])
    expect(provider.log.some((line) => line.includes("rollback to 1"))).toBe(true)
  })

  it("drops a step that swallowed the failure of a nested operation, as the abort-parent invariant requires", async () => {
    const provider = fakeSavepointProvider()
    const failing = definition(async () => { throw new Error("child failed") }, { key: "child-failing", atomicity: { kind: "standard", mode: "required" } })
    await run(provider, async ({ operation }) => {
      await expect(operation.savepoint(async (step) => {
        write(step.persistence, "before-child")
        await step.invoke(failing as never, {} as never).catch(() => undefined)
      })).rejects.toBeInstanceOf(ConfigurationError)
      write(operation.persistence, "after")
    })
    expect(provider.committed).toEqual(["after"])
  })

  it("refuses a nested operation's use of a context after its step ended", async () => {
    const provider = fakeSavepointProvider()
    let leakedInvoke: MutationOperationContext["invoke"] | undefined
    await run(provider, async ({ operation }) => {
      await operation.savepoint(async (step) => { leakedInvoke = step.invoke })
    })
    await expect(leakedInvoke!(definition(async () => 1) as never, {} as never)).rejects.toBeInstanceOf(OperationContextInactiveError)
  })
})

describe("held retry-safe effects respect the run's cancellation", () => {
  it("refuses to hold a retry-safe effect once the run is cancelled, and drops the step", async () => {
    const provider = fakeSavepointProvider()
    const controller = new AbortController()
    let ran = false
    await expect(run(provider, async ({ operation }) => {
      await operation.savepoint(async (step) => {
        controller.abort()
        await step.addEffect(retrySafeEffect({ name: "late", run: async () => { ran = true } }))
      })
    }, {}, { signal: controller.signal })).rejects.toThrow()
    expect(ran).toBe(false)
    expect(provider.committed).toEqual([])
  })
})
