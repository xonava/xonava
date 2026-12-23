// Source of truth for the code blocks in docs/guides/access-through-related-rows.md.
import { defineAbacModule, type AbacPolicy } from "@xonava/core/domain"
import { defineEntity } from "@xonava/core/entity"
import type { EntityDescriptor } from "@xonava/core/persistence"

// --8<-- entities
export type Appointment = { id: string; tenantId: string; title: string; version: number }
export type AppointmentStaff = { id: string; tenantId: string; appointmentId: string; staffId: string; deletedAt: string | null }

export const appointmentStaff: EntityDescriptor<AppointmentStaff> = {
  name: "appointment_staff",
  tenantField: "tenantId",
  deletedAtField: "deletedAt",
  fields: { id: { type: "uuid" }, tenantId: { type: "string" }, appointmentId: { type: "uuid" }, staffId: { type: "string" }, deletedAt: { type: "string", nullable: true } },
}

export const appointments = defineEntity<Appointment, never, never>({
  moduleKey: "app.appointments",
  entity: {
    name: "appointment",
    tenantField: "tenantId",
    versionField: "version",
    fields: { id: { type: "uuid" }, tenantId: { type: "string" }, title: { type: "string" }, version: { type: "number" } },
    memberships: { assignees: { link: appointmentStaff, rowField: "appointmentId", memberField: "staffId" } },
  },
  entityScope: { kind: "tenant" },
  policy: { skipCapabilityCheck: true },
  // Writes need validation schemas as for any entity; this example only reads.
  routes: { create: false, update: false, delete: false },
  cache: false,
})
// --8<-- end

// --8<-- policy
export const appointmentsCatalog = defineAbacModule({
  moduleKey: "app.appointments",
  actions: ["read"],
  capabilities: [],
  fields: { assignees: { key: "assignees", type: "membership", operators: ["includes"] } },
})

export const staffSeeTheirOwn: AbacPolicy = {
  source: { policyId: "assigned-appointments", scopeType: "tenant_default" },
  moduleKey: "app.appointments",
  effect: "allow",
  priority: 10,
  payload: {
    actions: ["read"],
    capabilities: [],
    conditions: {
      version: 2,
      systemScope: { logic: "AND", conditions: [] },
      userFilters: { logic: "AND", conditions: [{ field: "assignees", operator: "includes", userAttr: "user.id" }] },
    },
  },
}
// --8<-- end
