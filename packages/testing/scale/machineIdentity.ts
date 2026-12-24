import { Predicate } from "@xonava/core/domain"
import { API_KEY_ENTITY, createMachineIdentity, createMachineIdentityStore } from "@xonava/core/machine-identity"
import { createOperationServices } from "@xonava/core/operation"
import type { SemanticAtomicBatchProvider } from "@xonava/core/persistence"
import type { ScaleScenario } from "./scaleSuite.js"
import { seedTable, type SeedDialect } from "./seed.js"

/** API keys over 1000 accounts, ten accounts to a scope. */
export async function seedApiKeys(dialect: SeedDialect, table: string, rows: number): Promise<void> {
  await seedTable(dialect, table, rows, {
    id: dialect.cat("'key-'", dialect.pad("i", 8)),
    scope_id: dialect.cat("'scope-'", "((i % 1000) % 10)"),
    account_id: dialect.cat("'account-'", "(i % 1000)"),
    scopes: dialect.json("'[]'"),
    created_at: dialect.ts("0"),
    revision: "0",
  })
}

/** The two queries every deployment runs: authentication (on each request) and a page of one account's keys. */
export function machineIdentityScenarios(provider: () => SemanticAtomicBatchProvider): ScaleScenario[] {
  const identity = () => createMachineIdentity({
    store: createMachineIdentityStore(provider()),
    environment: { runtimeCapabilities: { deferredExecution: true, cache: false }, services: createOperationServices() },
    authorize: () => false, scopes: { operations: [], entities: {} },
  })
  return [
    { name: "api key authentication: one key by its public id", touches: /api_keys/i, rowsReadBudget: 5, run: async () => {
      await identity().authenticate(`sk_${"0".repeat(24)}_${"a".repeat(43)}`).then(() => { throw new Error("an unknown key authenticated") }, (error: { code?: string }) => { if (error.code !== "UNAUTHORIZED") throw error })
    } },
    { name: "api key list: a page of one account's keys", touches: /api_keys/i, rowsReadBudget: 200, run: async () => {
      const page = await createMachineIdentityStore(provider()).find(API_KEY_ENTITY, Predicate.and(Predicate.eq("scopeId", "scope-7"), Predicate.eq("accountId", "account-7")), 26)
      if (page.length !== 26) throw new Error(`key list returned ${page.length} rows`)
    } },
  ]
}
