import { GOVERNANCE_REQUEST_ENTITY, LEGAL_HOLD_ENTITY } from "@xonava/core/governance"
import { getTableColumns, type Table } from "drizzle-orm"

/** Maps the governance entities onto a dialect's tables. */
export function registerGovernanceEntitiesOn<TTable extends Table>(
  registry: { register(entity: never, table: TTable, columnMap: never): unknown },
  tables: { readonly governanceHolds: TTable; readonly governanceRequests: TTable },
): void {
  registry.register(LEGAL_HOLD_ENTITY as never, tables.governanceHolds, getTableColumns(tables.governanceHolds) as never)
  registry.register(GOVERNANCE_REQUEST_ENTITY as never, tables.governanceRequests, getTableColumns(tables.governanceRequests) as never)
}
