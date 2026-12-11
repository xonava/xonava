import { describe, expect, it } from "vitest"
import { createFrameworkWriteHandler } from "../createFrameworkWriteHandler"
import type { SerializedResponse } from "../idempotency"
import type { FrameworkAdapterDeps } from "../../server"
import type { IdempotencyPort, TransactionalIdempotencyPort } from "@xonava/core/events"
import type { PersistenceProvider } from "@xonava/core/persistence"
import { allowAllAbacBundle, allowAllModuleFacts, canonicalRequestNormalization } from "./canonicalRequest"
import { commitOnlyEffect } from "@xonava/core/operation"
import { allowUnrestricted } from "./allowUnrestricted"

/**
 * Pins the full operation boundary order of docs/spec/operation-ordering.md for
 * a mutation with required idempotency: reservation, transaction, authorization,
 * mutation, receipt, commit, post-commit work, then finalization.
 */
function setup(log: string[], options: { failExecute?: boolean } = {}) {
  const persistence = {
    dialect: "test",
    capabilities: { interactiveTransactions: true, atomicBatch: false, returningInsert: false, readSessions: false, jsonQueries: false, exactDecimal: false, persistentConnection: false, maxPageSize: 100 },
    repository: () => { throw new Error("unused") },
    runInTransaction: async (work: (scoped: PersistenceProvider) => Promise<unknown>) => {
      log.push("transaction.begin")
      try {
        const result = await work(persistence)
        log.push("transaction.commit")
        return result
      } catch (error) {
        log.push("transaction.rollback")
        throw error
      }
    },
  } as unknown as PersistenceProvider
  const port: TransactionalIdempotencyPort<SerializedResponse> = {
    acquire: async () => { log.push("idempotency.reserve"); return { outcome: "acquired", token: "token-1" } },
    renew: async () => undefined,
    markCommittedInTransaction: async () => { log.push("idempotency.receipt") },
    complete: async () => { log.push("idempotency.finalize") },
    abandon: async () => { log.push("idempotency.abandon") },
  }
  const deps = {
    assertValidCsrf: () => undefined,
    resolveAbacBundle: async ({ moduleKey }: { moduleKey: string }) => allowAllAbacBundle(moduleKey),
    resolveModuleAuthorizationFacts: allowAllModuleFacts,
    createIdempotencyPort: <TResult>() => port as unknown as IdempotencyPort<TResult>,
  } as unknown as FrameworkAdapterDeps
  const handler = createFrameworkWriteHandler({
    adapterDeps: deps,
    requestNormalization: canonicalRequestNormalization(undefined, "test.module"),
    scope: { scope: "platform" },
    moduleKey: "test.module",
    action: "create",
    skipCapabilityCheck: true,
    runtimeCapabilities: { deferredExecution: true, cache: true },
    createPersistence: () => persistence,
    definition: {
      key: "test.module.create", kind: "mutation", idempotency: { mode: "required" }, atomicity: { kind: "standard", mode: "required" },
      authorization: { authorize: async (args: Parameters<typeof allowUnrestricted.authorize>[0]) => { log.push("pre-image.authorize"); return allowUnrestricted.authorize(args) } },
      execute: async ({ operation }: { operation: { addEffect(effect: ReturnType<typeof commitOnlyEffect>): Promise<void> } }) => {
        log.push("mutation")
        if (options.failExecute) throw new Error("mutation failed")
        await operation.addEffect(commitOnlyEffect({ name: "notify", run: async () => { log.push("effect.best-effort") } }))
        return { id: "created" }
      },
      afterCommit: async () => { log.push("afterCommit.hook") },
    } as never,
    resolveResourceIdentity: () => ({ entity: "test.module", id: "resource-1" }),
    recoverCommittedResponse: async () => ({ id: "recovered" }),
    resolveInput: async () => { log.push("resolve.input"); return {} },
    validation: { body: { parse: (value: unknown) => value, parseAsync: async (value: unknown) => value } },
  } as never)
  return { handler }
}

const post = () => new Request("https://example.test", { method: "POST", body: "{}", headers: { "content-type": "application/json", "Idempotency-Key": "order-key" } })

describe("operation boundary order through the write handler", () => {
  it("reserves, authorizes and mutates in one transaction, commits, runs post-commit work, then finalizes", async () => {
    const log: string[] = []
    const response = await setup(log).handler(post())
    expect(response.status).toBe(200)
    expect(log).toEqual([
      "idempotency.reserve",
      "resolve.input",
      "transaction.begin",
      "pre-image.authorize",
      "mutation",
      "idempotency.receipt",
      "transaction.commit",
      "afterCommit.hook",
      "effect.best-effort",
      "idempotency.finalize",
    ])
  })

  it("releases the reservation and never finalizes when the mutation fails", async () => {
    const log: string[] = []
    const response = await setup(log, { failExecute: true }).handler(post())
    expect(response.status).toBe(500)
    expect(log).toEqual([
      "idempotency.reserve",
      "resolve.input",
      "transaction.begin",
      "pre-image.authorize",
      "mutation",
      "transaction.rollback",
      "idempotency.abandon",
    ])
  })
})
