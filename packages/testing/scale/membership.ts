import { Predicate } from "@xonava/core/domain"
import type { EntityDescriptor, PersistenceProvider, UnversionedEntityDescriptor } from "@xonava/core/persistence"
import type { ScaleScenario } from "./scaleSuite.js"

/** `scale_items` again, with a membership field: who is assigned to a row, in `scale_links` (primary key (row_id, member_id), index (member_id, row_id)). */
export const SCALE_LINK = "scaleLink"
export const scaleLinkDescriptor: EntityDescriptor<{ id: string; rowId: string; memberId: string }> = {
  name: SCALE_LINK, primaryKey: "id", fields: { id: { type: "string" }, rowId: { type: "string" }, memberId: { type: "string" } },
}
type ScaleAssigned = { id: string; grp: string; seq: number; name: string }
export const SCALE_ASSIGNED = "scaleAssigned"
export const scaleAssignedDescriptor: EntityDescriptor<ScaleAssigned> = {
  name: SCALE_ASSIGNED, primaryKey: "id",
  fields: { id: { type: "string" }, grp: { type: "string" }, seq: { type: "number" }, name: { type: "string" } },
  memberships: { assignees: { link: scaleLinkDescriptor, rowField: "rowId", memberField: "memberId" } },
}

/** Run after `scale_items` is seeded: every row has another member, and one group's rows also have "me". */
export const SEED_SCALE_LINKS = [
  "INSERT INTO {links} (id, row_id, member_id) SELECT id, id, 'other' FROM {items}",
  "INSERT INTO {links} (id, row_id, member_id) SELECT id, id, 'me' FROM {items} WHERE grp = 'g7'",
]

export function membershipScenarios(provider: () => PersistenceProvider): ScaleScenario[] {
  return [
    { name: "membership list: a filtered page with the correlated EXISTS and the page's members", touches: /scale_links/i, rowsReadBudget: 3000, run: async () => {
      const page = await provider().repository<ScaleAssigned>(scaleAssignedDescriptor as UnversionedEntityDescriptor<ScaleAssigned>).findMany({
        filter: Predicate.and(Predicate.eq("grp", "g7"), Predicate.memberIncludes("assignees", "me")),
        sort: [{ field: "seq", direction: "asc" }], pagination: { kind: "offset", page: 1, pageSize: 25 },
      })
      if (page.rows.length !== 25) throw new Error(`membership list returned ${page.rows.length} rows`)
    } },
  ]
}
