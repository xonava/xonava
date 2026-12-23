import { APPROVAL_DECISION_ENTITY, APPROVAL_ENTITY, APPROVAL_NAMESPACE } from "@xonava/core/approval"
import { getTableColumns, type Table } from "drizzle-orm"

/** Maps the approval service's two entities onto a dialect's tables. */
export function registerApprovalEntitiesOn<TTable extends Table>(
  registry: { register(entity: never, table: TTable, columnMap: never, namespace: string): unknown },
  tables: { readonly approvals: TTable; readonly approvalDecisions: TTable },
): void {
  registry.register(APPROVAL_ENTITY as never, tables.approvals, getTableColumns(tables.approvals) as never, APPROVAL_NAMESPACE)
  registry.register(APPROVAL_DECISION_ENTITY as never, tables.approvalDecisions, getTableColumns(tables.approvalDecisions) as never, APPROVAL_NAMESPACE)
}
