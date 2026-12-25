import { expect } from "vitest"
import { z } from "zod"
import { createReadHandler, CRUD, defineRead, type CrudRuntime } from "@xonava/adapters/http"
import { contractSchema as s, defineRouteContract } from "@xonava/adapters/openapi"
import { createAbacBundle, defineAbacModule, Predicate, type AbacPolicy, type PredicateNode } from "@xonava/core/domain"
import { defineEntity } from "@xonava/core/entity"
import { checkCommand, deleteCommand, updateCommand, type AtomicBatchCommand, type EntityDescriptor, type InteractiveTransactionProvider, type PersistenceProvider, type SemanticAtomicBatchProvider } from "@xonava/core/persistence"
import { constrainSemanticCommands } from "../../../core/src/operation/authorizationPlanEnforcement.js"
import { allowAllModuleFacts, canonicalRequestNormalization, trustedSession } from "../../../adapters/src/http/__tests__/canonicalRequest.js"
import { withRoute } from "../../../adapters/src/http/__tests__/customReadFixture.js"
import { inMemoryIdempotencyPort } from "../../tests/inMemoryIdempotencyPort"

export type Appointment = { id: string; tenantId: string; version: number; title: string; note: string }
export type Link = { id: string; tenantId: string; appointmentId: string; staffId: string; deletedAt: string | null }
const MODULE = "app.appointments"

export const linkDescriptor: EntityDescriptor<Link> = {
  name: "appointment_staff", tenantField: "tenantId", deletedAtField: "deletedAt",
  fields: { id: { type: "string" }, tenantId: { type: "string" }, appointmentId: { type: "string" }, staffId: { type: "string" }, deletedAt: { type: "string", nullable: true } },
}

// A passthrough body: whatever a caller adds reaches the access checks, which must not believe it.
const body = z.object({ title: z.string(), note: z.string() }).passthrough()
export const appointments = defineEntity<Appointment, z.infer<typeof body>, Partial<z.infer<typeof body>>, Appointment, Appointment>({
  moduleKey: MODULE,
  entity: {
    name: "appointment", tenantField: "tenantId", versionField: "version", primaryKey: "id",
    fields: { id: { type: "string" }, tenantId: { type: "string" }, version: { type: "number" }, title: { type: "string" }, note: { type: "string" } },
    memberships: { assignees: { link: linkDescriptor, rowField: "appointmentId", memberField: "staffId" } },
  },
  entityScope: { kind: "tenant" }, policy: { skipCapabilityCheck: true }, cache: false, audit: false,
  filterableColumns: ["title"], sortableColumns: ["title"],
  validation: { idParams: z.object({ id: z.string() }).strict(), createBody: body, updateBody: body.partial() as never },
})

const catalog = defineAbacModule({
  moduleKey: MODULE, actions: ["read", "create", "update", "delete"], capabilities: [],
  fields: { id: { key: "id", type: "identifier", operators: ["equals"] }, tenantId: { key: "tenantId", type: "string", operators: ["equals"] }, version: { key: "version", type: "number", operators: ["equals"] }, note: { key: "note", type: "string", operators: ["equals"] }, title: { key: "title", type: "string", operators: ["equals"] }, assignees: { key: "assignees", type: "membership", operators: ["includes"] } },
})

type Clause = { field: string; operator: string; value?: string; userAttr?: string }
type Group = { logic: "AND" | "OR"; conditions: (Clause | Group)[] }
const mine: Clause = { field: "assignees", operator: "includes", userAttr: "user.id" }
const isBlocked: Clause = { field: "assignees", operator: "includes", value: "blocked" }
const titled = (value: string): Clause => ({ field: "title", operator: "equals", value })

function policy(id: string, effect: "allow" | "deny", filters: Group, fieldAccess?: object): AbacPolicy {
  return {
    source: { policyId: id, scopeType: "tenant_default" }, moduleKey: MODULE, effect, priority: effect === "deny" ? 20 : 10,
    payload: { actions: ["read", "create", "update", "delete"], capabilities: [], conditions: { version: 2, systemScope: { logic: "AND", conditions: [] }, userFilters: filters }, ...(fieldAccess ? { fieldAccess } : {}) } as never,
  }
}
const all: Group = { logic: "AND", conditions: [] }
const and = (...conditions: (Clause | Group)[]): Group => ({ logic: "AND", conditions })
const or = (...conditions: (Clause | Group)[]): Group => ({ logic: "OR", conditions })

interface Model { readonly member: (staff: string) => boolean; readonly title: string }
interface Variant {
  readonly name: string
  readonly policies: readonly AbacPolicy[]
  readonly visible: (row: Model, me: string) => boolean
  readonly noteHidden?: (row: Model, me: string) => boolean
}
const variants: readonly Variant[] = [
  { name: "allow or, deny membership", policies: [policy("a", "allow", or(mine, titled("open"))), policy("d", "deny", and(isBlocked))], visible: (r, me) => (r.member(me) || r.title === "open") && !r.member("blocked") },
  { name: "deny mine", policies: [policy("a", "allow", all), policy("d", "deny", and(mine))], visible: (r, me) => !r.member(me) },
  { name: "allow and", policies: [policy("a", "allow", and(mine, or(titled("open"), isBlocked)))], visible: (r, me) => r.member(me) && (r.title === "open" || r.member("blocked")) },
  { name: "field access", policies: [policy("a", "allow", all), policy("f", "allow", and(mine), { read: { id: "allow", tenantId: "allow", version: "allow", title: "allow" } })], visible: () => true, noteHidden: (r, me) => r.member(me) },
]

const STAFF = ["s-1", "S-1", "s-1 ", "s-2", "blocked"]
const TENANTS = ["t-a", "t-b"]

function seed(count: number): { rows: Appointment[]; links: Link[] } {
  let state = 17
  const random = (bound: number) => { state = (state * 48271) % 2147483647; return state % bound }
  const rows: Appointment[] = []
  const links: Link[] = []
  for (let i = 0; i < count; i += 1) {
    rows.push({ id: `m-${String(i).padStart(3, "0")}`, tenantId: TENANTS[random(5) === 0 ? 1 : 0]!, version: 1, title: random(3) === 0 ? "open" : "closed", note: "n" })
  }
  let id = 0
  for (const row of rows) {
    for (let n = random(4); n > 0; n -= 1) {
      const link: Link = {
        id: `l-${id++}`, appointmentId: row.id, staffId: STAFF[random(STAFF.length)]!,
        // A link row of another tenant must never grant; a soft-deleted one does not count.
        tenantId: random(5) === 0 ? TENANTS.find((t) => t !== row.tenantId)! : row.tenantId,
        deletedAt: random(6) === 0 ? "2026-01-01" : null,
      }
      links.push(link)
      if (random(5) === 0) links.push({ ...link, id: `l-${id++}` })
    }
  }
  return { rows, links }
}

export interface MembershipStore {
  readonly provider: PersistenceProvider
  reset(rows: readonly Appointment[], links: readonly Link[]): Promise<void>
}

function handlers(provider: PersistenceProvider, variant: Variant, me: string) {
  const runtime: CrudRuntime = {
    adapterDeps: {
      assertValidCsrf: () => undefined, createIdempotencyPort: inMemoryIdempotencyPort, resolveModuleAuthorizationFacts: allowAllModuleFacts,
      resolveAbacBundle: () => createAbacBundle({ provider: { resolve: async () => [...variant.policies] }, mode: "tenant", moduleKey: MODULE, catalog, context: { userId: me, tenantId: "t-a" } }),
    } as never,
    requestNormalization: canonicalRequestNormalization(trustedSession({ kind: "tenant", tenantId: "t-a" }, me), MODULE),
    scope: { scope: "tenant" },
    createPersistence: () => provider,
    getCacheAdapter: async () => ({}) as never,
  }
  return { ...CRUD(appointments, runtime), custom: createReadHandler(withRoute(runtime, customList.contract), customList) }
}

/** The whole rows, as a declared read hands them over; which rows and fields the caller sees is decided through the link table. */
const customList = defineRead({
  contract: defineRouteContract({ operationId: "customAppointments", method: "GET", path: "/custom/custom", output: s.object({ rows: s.array(s.object({ id: s.string(), tenantId: s.string(), version: s.integer(), title: s.string(), note: s.string() })) }) }),
  moduleKey: MODULE, action: "read", skipCapabilityCheck: true, returns: { entity: appointments, at: "rows" },
  load: async ({ persistence, readScope }) => ({ rows: (await persistence.repository<Appointment>(appointments.entity as never).findMany({ filter: readScope!, pagination: { kind: "offset", page: 1, pageSize: 100 } })).rows }),
})

let key = 0
const request = (method: string, path: string, data?: unknown, version?: number) => new Request(`https://test.local${path}`, {
  method,
  headers: { "content-type": "application/json", "idempotency-key": `md-${key++}`, ...(version === undefined ? {} : { "if-match": String(version) }) },
  ...(data === undefined ? {} : { body: JSON.stringify(data) }),
})
const params = (id: string) => ({ params: Promise.resolve({ id }) })

const modelOf = (row: Appointment, links: readonly Link[]): Model => ({
  title: row.title,
  member: (staff) => links.some((l) => l.appointmentId === row.id && l.tenantId === row.tenantId && l.staffId === staff && l.deletedAt === null),
})

export async function assertMembershipDifferential(store: MembershipStore): Promise<void> {
  const { rows, links } = seed(40)
  for (const variant of variants) {
    for (const me of ["s-1", "S-1"]) {
      await store.reset(rows, links)
      const api = handlers(store.provider, variant, me)
      const label = `${variant.name} as ${me}`
      const expected = rows.filter((row) => row.tenantId === "t-a" && variant.visible(modelOf(row, links), me)).map((row) => row.id)

      const listed = await api.list(request("GET", "/appointments?pageSize=100"))
      const listText = await listed.text()
      expect(listed.status, `${label}: ${listText}`).toBe(200)
      expect(listText).not.toContain("assignees")
      const listBody = JSON.parse(listText) as { data?: unknown; rows?: unknown }
      const listRows = (Array.isArray(listBody.data) ? listBody.data : Array.isArray(listBody.rows) ? listBody.rows : (listBody.data as { rows: unknown[] }).rows) as Appointment[]
      expect(listRows.map((row) => row.id).sort(), label).toEqual(expected)
      for (const row of listRows) {
        const hidden = variant.noteHidden?.(modelOf(rows.find((r) => r.id === row.id)!, links), me) === true
        expect(Object.hasOwn(row, "note"), `${label} list note ${row.id}`).toBe(!hidden)
      }

      const custom = await api.custom(request("GET", "/custom/custom"))
      const customText = await custom.text()
      expect(custom.status, `${label} custom: ${customText}`).toBe(200)
      const byId = (a: Appointment, b: Appointment) => (a.id < b.id ? -1 : 1)
      expect((JSON.parse(customText) as { rows: Appointment[] }).rows.sort(byId), `${label} custom`).toEqual([...listRows].sort(byId))

      for (const row of rows) {
        const allowed = expected.includes(row.id)
        const detail = await api.detail(request("GET", `/appointments/${row.id}`), { id: row.id })
        const text = await detail.text()
        expect(detail.status === 200, `${label} detail ${row.id}: ${detail.status} ${text}`).toBe(allowed)
        expect(text).not.toContain("assignees")
        if (allowed) expect(text.includes("\"note\""), `${label} detail note ${row.id}`).toBe(variant.noteHidden?.(modelOf(row, links), me) !== true)

        const updated = await api.update(request("PATCH", `/appointments/${row.id}`, { note: "changed" }, 1), params(row.id))
        const updatedText = await updated.text()
        expect(updated.status === 200, `${label} update ${row.id}: ${updated.status} ${updatedText}`).toBe(allowed)
        expect(updatedText).not.toContain("assignees")

        const deleted = await api.delete(request("DELETE", `/appointments/${row.id}`, undefined, allowed ? 2 : 1), params(row.id))
        expect(deleted.status < 300, `${label} delete ${row.id}: ${deleted.status} ${await deleted.text()}`).toBe(allowed)
      }
    }
  }
}

/** The repository against the model, including the negation a policy cannot spell; then what a caller must not reach. */
export async function assertMembershipRepository(store: MembershipStore): Promise<void> {
  const { rows, links } = seed(60)
  await store.reset(rows, links)
  const repository = store.provider.repository<Appointment>(appointments.entity as never)
  const has = (staff: string) => Predicate.memberIncludes("assignees", staff)
  const cases: [PredicateNode, (model: Model) => boolean][] = [
    [has("s-1"), (m) => m.member("s-1")],
    [has("s-1 "), (m) => m.member("s-1 ")],
    [Predicate.not(has("S-1")), (m) => !m.member("S-1")],
    [Predicate.or(Predicate.not(has("s-2")), Predicate.eq("title", "open")), (m) => !m.member("s-2") || m.title === "open"],
    [Predicate.and(has("s-2"), Predicate.not(has("blocked"))), (m) => m.member("s-2") && !m.member("blocked")],
  ]
  for (const [filter, model] of cases) {
    const expected = rows.filter((row) => model(modelOf(row, links))).map((row) => row.id)
    const found = await repository.findMany({ filter, pagination: { kind: "offset", page: 1, pageSize: 100 } })
    expect(found.rows.map((row) => row.id).sort()).toEqual(expected)
    expect(await repository.countUpTo!(filter, 1000)).toBe(expected.length)
    const paged = await repository.findMany({ filter, sort: [{ field: "id", direction: "asc" }], pagination: { kind: "cursor", direction: "after", limit: 100 } as never })
    expect(paged.rows.map((row) => row.id)).toEqual(expected)
    expect(JSON.stringify(found.rows)).not.toContain("assignees")
  }

  // A link removed between the decision and the write: the write carries the EXISTS and matches nothing.
  const target = rows.find((row) => modelOf(row, links).member("s-1"))!
  const guarded = Predicate.and(Predicate.eq("id", target.id), has("s-1"))
  expect(await repository.findOneWhere!(guarded)).not.toBeNull()
  await store.reset(rows, links.filter((link) => !(link.appointmentId === target.id && link.staffId === "s-1")))
  expect(await repository.updateOneWhereReturning!(guarded, { note: "late" }, { optimisticConcurrency: { expectedVersion: 1 } }).catch(() => null)).toBeNull()
  expect((await repository.deleteWhere!(guarded, { optimisticConcurrency: { expectedVersion: 1 } }).catch(() => ({ deletedCount: 0 }))).deletedCount).toBe(0)
  expect((await repository.findById(target.id))?.note).toBe("n")

  const api = handlers(store.provider, variants[0]!, "s-1")
  for (const query of ["filters=" + encodeURIComponent(JSON.stringify([{ field: "assignees", operator: "eq", value: "s-2" }])), "sortBy=assignees", "fields=assignees"]) {
    const response = await api.list(request("GET", `/appointments?${query}`))
    const text = await response.text()
    expect(response.status >= 400 || !text.includes("\"assignees\""), `${query}: ${response.status} ${text}`).toBe(true)
  }
}

/** A caller who writes the membership field into a body gains nothing: on create it is UNKNOWN, on update the row's own links decide. */
export async function assertMembershipForgery(store: MembershipStore): Promise<void> {
  const row: Appointment = { id: "f-1", tenantId: "t-a", version: 1, title: "open", note: "n" }
  await store.reset([row], [])
  const repository = store.provider.repository<Appointment>(appointments.entity as never)
  const count = async () => (await repository.findMany({ pagination: { kind: "offset", page: 1, pageSize: 100 } })).rows.length
  const forged = { assignees: ["s-1", "blocked"] }

  // Allow: only an assignee may create, and nobody is assigned to a row that does not exist yet.
  const allowMine = handlers(store.provider, { name: "allow mine", policies: [policy("a", "allow", and(mine))], visible: () => true }, "s-1")
  const created = await allowMine.create(request("POST", "/appointments", { title: "open", note: "x", ...forged }))
  expect(created.status, await created.clone().text()).toBe(403)
  expect(await count()).toBe(1)

  // Deny: an empty forged array must not prove that the caller is not blocked.
  const denyBlocked = handlers(store.provider, variants[0]!, "s-1")
  const denied = await denyBlocked.create(request("POST", "/appointments", { title: "open", note: "x", assignees: [] }))
  expect(denied.status, await denied.clone().text()).toBe(403)
  expect(await count()).toBe(1)

  // Update: the row is writable while it is "open"; leaving that needs a real link, not a forged one.
  const either = handlers(store.provider, { name: "mine or open", policies: [policy("a", "allow", or(mine, titled("open")))], visible: () => true }, "s-1")
  const escaped = await either.update(request("PATCH", "/appointments/f-1", { title: "closed", ...forged }, 1), params("f-1"))
  expect(escaped.status, await escaped.clone().text()).toBeGreaterThanOrEqual(400)
  expect((await repository.findById("f-1"))?.title).toBe("open")
}

/** Semantic atomic batches constrained by a mutation plan whose resource predicate asks the membership. */
export async function assertMembershipBatch(store: MembershipStore): Promise<void> {
  const rows: Appointment[] = ["mine", "theirs"].map((id) => ({ id, tenantId: "t-a", version: 1, title: "open", note: "n" }))
  const reset = () => store.reset(rows, [{ id: "l-mine", tenantId: "t-a", appointmentId: "mine", staffId: "s-1", deletedAt: null }, { id: "l-theirs", tenantId: "t-b", appointmentId: "theirs", staffId: "s-1", deletedAt: null }])
  const plan = { operationKind: "mutation", mandatoryResourcePredicate: Predicate.memberIncludes("assignees", "s-1"), dynamicFacts: [], writableFields: new Set(["note"]) } as never
  const provider = store.provider as unknown as SemanticAtomicBatchProvider
  const run = (commands: AtomicBatchCommand[]) => provider.executeSemanticAtomicBatch(constrainSemanticCommands(commands, plan))
  const repository = store.provider.repository<Appointment>(appointments.entity as never)
  const entity = appointments.entity
  const update = (id: string) => updateCommand({ entity, id, values: { note: "batch" }, expectedVersion: 1 })

  await reset()
  await run([checkCommand({ entity, id: "mine" }), update("mine")])
  expect((await repository.findById("mine"))?.note).toBe("batch")
  await run([deleteCommand({ entity, id: "mine", expectedVersion: 2 })])
  expect(await repository.findById("mine")).toBeNull()

  for (const refused of [update("theirs"), deleteCommand({ entity, id: "theirs", expectedVersion: 1 }), checkCommand({ entity, id: "theirs" })]) {
    await reset()
    // The member's own write comes first: a refused command takes it back with the whole batch.
    await expect(run([update("mine"), refused])).rejects.toThrow()
    expect((await repository.findById("mine"))?.note, refused.kind).toBe("n")
    expect((await repository.findById("theirs"))?.note, refused.kind).toBe("n")
  }
}

/** The link is deleted and committed on a second connection between the decision and the conditional write. */
export async function assertMembershipRace(store: MembershipStore): Promise<void> {
  const row: Appointment = { id: "r-1", tenantId: "t-a", version: 1, title: "open", note: "n" }
  const guarded = Predicate.and(Predicate.eq("id", "r-1"), Predicate.memberIncludes("assignees", "s-1"))
  const provider = store.provider as InteractiveTransactionProvider
  for (const write of ["update", "delete"] as const) {
    await store.reset([row], [{ id: "l-r", tenantId: "t-a", appointmentId: "r-1", staffId: "s-1", deletedAt: null }])
    let written: unknown = "not run"
    await provider.runInTransaction(async (scoped) => {
      const repository = scoped.repository<Appointment>(appointments.entity as never)
      expect(await repository.findOneWhere!(guarded)).not.toBeNull()
      // Outside the transaction, so on another pooled connection, and committed when it returns.
      await store.provider.repository<Link>(linkDescriptor as never).deleteWhere!(Predicate.eq("appointmentId", "r-1"), {} as never)
      const options = { optimisticConcurrency: { expectedVersion: 1 } }
      written = write === "update"
        ? await repository.updateOneWhereReturning!(guarded, { note: "late" }, options)
        : (await repository.deleteWhere!(guarded, options)).deletedCount
    }).catch((error: unknown) => { written = error })
    expect(write === "update" ? written === null || written instanceof Error : written === 0 || written instanceof Error, `${write}: ${String(written)}`).toBe(true)
    expect((await store.provider.repository<Appointment>(appointments.entity as never).findById("r-1"))?.note, write).toBe("n")
  }
}

const pagedAppointments = defineEntity<Appointment, z.infer<typeof body>, Partial<z.infer<typeof body>>, Appointment, Appointment>({
  moduleKey: MODULE,
  entity: appointments.entity,
  entityScope: { kind: "tenant" }, policy: { skipCapabilityCheck: true }, cache: false, audit: false,
  pagination: { strategy: "cursor", uniqueFields: ["id"] }, listDefaults: { sortColumn: "id" }, sortableColumns: ["id"],
  validation: { idParams: z.object({ id: z.string() }).strict(), createBody: body, updateBody: body.partial() as never },
})

/** A parent that is not membership-restricted and includes appointments, which are. */
const assignments = defineEntity<Link, never, never>({
  moduleKey: "app.assignments",
  entity: linkDescriptor,
  entityScope: { kind: "tenant" }, policy: { skipCapabilityCheck: true }, cache: false, audit: false, routes: { create: false, update: false, delete: false },
  relations: { appointment: { kind: "many-to-one", target: () => appointments, localKey: "appointmentId", targetKey: "id" } },
  includes: { list: ["appointment"], detail: ["appointment"] },
} as never)

export async function assertMembershipPagesAndIncludes(store: MembershipStore): Promise<void> {
  const { rows, links } = seed(40)
  await store.reset(rows, links)
  const open: AbacPolicy = { source: { policyId: "assignments", scopeType: "tenant_default" }, moduleKey: "app.assignments", effect: "allow", priority: 1, payload: { actions: ["read"], capabilities: [], conditions: { version: 2, systemScope: all, userFilters: all } } as never }
  for (const variant of variants.slice(0, 3)) {
    const me = "s-1"
    const expected = rows.filter((row) => row.tenantId === "t-a" && variant.visible(modelOf(row, links), me)).map((row) => row.id)
    const runtime = (moduleKey: string) => ({
      adapterDeps: {
        assertValidCsrf: () => undefined, createIdempotencyPort: inMemoryIdempotencyPort, resolveModuleAuthorizationFacts: allowAllModuleFacts,
        resolveAbacBundle: ({ moduleKey: asked }: { moduleKey: string }) => createAbacBundle({
          provider: { resolve: async () => (asked === MODULE ? [...variant.policies] : [open]) }, mode: "tenant", moduleKey: asked,
          catalog: asked === MODULE ? catalog : defineAbacModule({ moduleKey: asked, actions: ["read"], capabilities: [], fields: {} }),
          context: { userId: me, tenantId: "t-a" },
        }),
      } as never,
      requestNormalization: canonicalRequestNormalization(trustedSession({ kind: "tenant", tenantId: "t-a" }, me), moduleKey),
      scope: { scope: "tenant" as const },
      createPersistence: () => store.provider,
      getCacheAdapter: async () => ({}) as never,
      resources: [appointments, assignments],
      cursorIntegrity: { sign: async () => new Uint8Array(32), verify: async () => true },
    })

    const paged = CRUD(pagedAppointments, runtime(MODULE) as never)
    const seen: string[] = []
    let cursor: string | undefined
    do {
      const response = await paged.list(request("GET", `/appointments?limit=3${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ""}`))
      const text = await response.text()
      expect(response.status, text).toBe(200)
      expect(text).not.toContain("assignees")
      const page = JSON.parse(text) as { rows: { id: string }[]; pageInfo: { hasNextPage: boolean; endCursor?: string } }
      seen.push(...page.rows.map((row) => row.id))
      cursor = page.pageInfo.hasNextPage ? page.pageInfo.endCursor : undefined
    } while (cursor !== undefined)
    expect(seen, `${variant.name} cursor pages`).toEqual(expected)

    const response = await CRUD(assignments, runtime("app.assignments") as never).list(request("GET", "/assignments?include=appointment&pageSize=100"))
    const text = await response.text()
    expect(response.status, text).toBe(200)
    expect(text).not.toContain("assignees")
    const listed = (JSON.parse(text) as { rows: { appointmentId: string; appointment?: { id: string } | null }[] }).rows
    expect(listed.length).toBeGreaterThan(20)
    for (const link of listed) expect(link.appointment?.id ?? null, `${variant.name} include ${link.appointmentId}`).toBe(expected.includes(link.appointmentId) ? link.appointmentId : null)
    expect(listed.some((link) => link.appointment)).toBe(true)
  }
}
