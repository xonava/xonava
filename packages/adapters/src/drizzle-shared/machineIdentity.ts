import { getTableColumns, type AnyColumn, type Table } from "drizzle-orm"
import { API_KEY_ENTITY, MACHINE_IDENTITY_CLAIM_ENTITY, SERVICE_ACCOUNT_ENTITY } from "@xonava/core/machine-identity"
import type { DrizzleEntityRegistryLike } from "./defineDrizzleEntity.js"

/** The three tables of the framework schema (or an application's own, with the same columns). */
export interface MachineIdentityTables<TTable extends Table> {
  readonly serviceAccounts: TTable
  readonly apiKeys: TTable
  readonly machineIdentityClaims: TTable
}

/**
 * Registers the machine-identity entities on a Drizzle registry, so `createMachineIdentityStore(provider)` can use a
 * provider built from it: `registerMachineIdentityEntities(registry, createPgFrameworkSchema({ schema }))`.
 */
export function registerMachineIdentityEntities<TTable extends Table>(registry: DrizzleEntityRegistryLike<TTable>, tables: MachineIdentityTables<TTable>): void {
  registry.register(SERVICE_ACCOUNT_ENTITY, tables.serviceAccounts, getTableColumns(tables.serviceAccounts) as Record<string, AnyColumn>)
  registry.register(API_KEY_ENTITY, tables.apiKeys, getTableColumns(tables.apiKeys) as Record<string, AnyColumn>)
  registry.register(MACHINE_IDENTITY_CLAIM_ENTITY, tables.machineIdentityClaims, getTableColumns(tables.machineIdentityClaims) as Record<string, AnyColumn>)
}
