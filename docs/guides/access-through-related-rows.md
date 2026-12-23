# Access through related rows

A condition such as "staff see only the appointments they are assigned to" asks a link table. Declare it as a
**membership**: a virtual, read-only field of the entity that a policy asks with `includes`. It is not a column, never
appears in a response, filter, sort, search, `fields` selection, body, audit value, outbox record or OpenAPI schema.

## 1. Declare the link and the membership

```ts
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
```

Register both entities, with their tables, in the same registry. The link needs a `tenantField` when the entity has
one; its `deletedAtField` and `activeRowFilter` leave rows out. The member column must be text or uuid.

## 2. Ask it in a policy

```ts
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
```

`includes` takes exactly one `userAttr` or string `value`. An unresolved user attribute grants nothing under allow and
still denies under deny. Lists and counts filter with a correlated `EXISTS`; updates and deletes repeat it in their
`WHERE`, so a link removed after the decision makes the write fail.

## 3. Index the link table

```sql
CREATE INDEX appointment_staff_row ON appointment_staff (appointment_id, staff_id, tenant_id);
CREATE INDEX appointment_staff_member ON appointment_staff (staff_id, appointment_id);
```

The first serves the probe for one row. The second lets PostgreSQL and MySQL drive a list from the member. D1 (SQLite)
walks the rows the other conditions select and probes each one, so keep an index for the tenant and the usual filters.

## Limits

- Tenant and platform scoped entities only: an `application` scoped entity is refused, because a link carries no
  application key.
- A membership is always unknown on create: an allow that depends on it permits no insert, and a deny that depends on it
  refuses every insert. Only members the framework read from the link table are believed, never an array in a body.
- No read cache: `memberships` and `cache` together are refused.
- Every row a repository returns costs one extra bounded query per membership field. Past 10,000 link rows for one page
  the field is left unknown: an allow grants nothing and a deny applies.
- A copy of a row (`{ ...row }`) in your own hook loses the hidden members, with the same fail-closed result.
- Row-level security generation and read models refuse such a policy.
