import { describe, expect, it } from "vitest"
import { defineEntity } from "@xonava/core/entity"
import type { ExecutionScope } from "@xonava/core/domain"
import { replicaReadSource, primaryReadSource, type EntityDescriptor, type PersistenceProvider, type RepositoryReadSource, type SourceLagReading } from "@xonava/core/persistence"
import { CRUD } from "../../../adapters/src/http/crud.js"
import { createFetchCrudRouter } from "../../../adapters/src/fetch/index.js"
import { TrustedPersistenceRouter } from "../../../adapters/src/server/index.js"
import { allowAllAbacBundle, allowAllModuleFacts } from "../../../adapters/src/http/__tests__/canonicalRequest.js"
import { SESSION_HEADER, TENANT, binding, normalization } from "./crudOpenApi.js"

export type RcRow = { id: string; tenantId: string; name: string; version: number }
export const rcDescriptor: EntityDescriptor<RcRow> = {
  name: "rcwidget", primaryKey: "id", tenantField: "tenantId", versionField: "version",
  fields: { id: { type: "uuid" }, tenantId: { type: "string" }, name: { type: "string" }, version: { type: "number" } },
}
const ROW_ID = "11111111-1111-4111-8111-111111111111"

export interface CrudHttpReadConsistencyDriver {
  /** A provider on the real database whose repositories prove what `readSource` says (the dialect's default when omitted). */
  provider(readSource?: RepositoryReadSource): PersistenceProvider
  /** The database has a replica topology to simulate (a repository bound to `replicaReadSource`); D1 has one source. */
  readonly replicas: boolean
}

type Lag = { reading: SourceLagReading | (() => SourceLagReading); calls: number }
const lagPort = (lag: Lag) => ({ readLag: async () => { lag.calls += 1; return typeof lag.reading === "function" ? lag.reading() : lag.reading } })
const known = (lagMs: number): SourceLagReading => ({ kind: "lag", lagMs, observedAtMs: Date.now() })

const HEADERS = { [SESSION_HEADER]: "ok" }
const READ_CONFIG = {
  list: { allow: ["strong", "eventual", "bounded-stale"], minLagMs: 1000 },
  detail: { allow: ["strong", "bounded-stale"], minLagMs: 500, fallbackToPrimary: true },
} as const

/** A scoped view of a provider, as a router binding must hand out. */
function scoped(provider: PersistenceProvider, scope: ExecutionScope): PersistenceProvider {
  return Object.create(provider, { scope: { value: scope }, scopeId: { value: JSON.stringify(scope) } }) as PersistenceProvider
}

function buildApp(createPersistence: () => PersistenceProvider, resolveReadPersistence?: Parameters<typeof CRUD>[1]["resolveReadPersistence"]) {
  const moduleKey = "rc.widgets"
  const routeBindings = Object.freeze({
    list: binding(moduleKey, "rcw", "list", "/rcw", "authenticated"),
    detail: binding(moduleKey, "rcw", "detail", "/rcw", "authenticated"),
  })
  const widget = defineEntity<RcRow, never, never>({
    moduleKey, entity: rcDescriptor, entityScope: { kind: "tenant" }, policy: { skipCapabilityCheck: true }, cache: false, audit: false,
    routes: { create: false, update: false, delete: false },
    filterableColumns: ["name"], sortableColumns: ["name"], listDefaults: { sortColumn: "name" },
    readConsistency: READ_CONFIG as never,
  } as never)
  const handlers = CRUD(widget, {
    adapterDeps: {
      assertValidCsrf: () => undefined,
      resolveModuleAuthorizationFacts: allowAllModuleFacts,
      resolveAbacBundle: ({ moduleKey: key }: { moduleKey: string }) => allowAllAbacBundle(key),
    },
    createPersistence, getCacheAdapter: () => Promise.reject(new Error("cache is disabled")),
    requestNormalization: normalization(routeBindings as never, moduleKey), scope: { scope: "tenant" },
    ...(resolveReadPersistence ? { resolveReadPersistence } : {}),
  } as never)
  const fetch = createFetchCrudRouter({ "/rcw": handlers } as never)
  const get = (path: string) => fetch(new Request(`http://rc.test/rcw${path}`, { headers: HEADERS }))
  return { list: (query: string) => get(`?${query}`), detail: (query: string) => get(`/${ROW_ID}?${query}`) }
}

const source = (response: Response) => [response.headers.get("x-xonava-read-source"), response.headers.get("x-xonava-read-fallback")]
const lagHeader = (response: Response) => Number(response.headers.get("x-xonava-read-lag-ms"))
const BOUNDED = "consistency=bounded-stale"

/**
 * An HTTP caller asks for `bounded-stale` with a maximum lag. On a real database, with scripted lag ports (known, unknown and
 * exceeded), the response says what served the read, a refusal is a retryable 503, and a route's floor and fallback are its own.
 */
export function defineCrudHttpReadConsistencySuite(label: string, driver: CrudHttpReadConsistencyDriver): void {
  // Seeded by the first test, once the table exists.
  let seeded: Promise<unknown> | undefined
  const ready = async () => {
    seeded ??= driver.provider(primaryReadSource()).repository<RcRow>(rcDescriptor as never).insert({ id: ROW_ID, tenantId: TENANT, name: "seeded", version: 1 } as never)
    await seeded
  }
  const rowsOf = async (response: Response) => ((await response.json()) as { rows: { id: string }[] }).rows.map((row) => row.id)
  const primaryApp = () => buildApp(() => driver.provider(primaryReadSource()))

  describe(`${label}: HTTP bounded-stale reads on one source`, () => {
    it("serves bounded-stale from the primary with zero lag, and every class the route allows", async () => {
      await ready()
      const app = primaryApp()
      const list = await app.list(`${BOUNDED}&maxLagMs=1000`)
      expect(list.status).toBe(200)
      expect(await rowsOf(list)).toEqual([ROW_ID])
      expect(source(list)).toEqual(["primary", null])
      expect(lagHeader(list)).toBe(0)
      const detail = await app.detail(`${BOUNDED}&maxLagMs=500`)
      expect(detail.status).toBe(200)
      expect(source(detail)).toEqual(["primary", null])
      for (const name of ["strong", "eventual"]) {
        const response = await app.list(`consistency=${name}`)
        expect(response.status).toBe(200)
        expect(source(response)).toEqual(["primary", null])
      }
      const plain = await app.list("")
      expect(plain.status).toBe(200)
      expect(plain.headers.get("x-xonava-read-source")).toBeNull()
    })

    it("refuses below the floor, an unknown class, transaction and a forced fallback with 400, reading nothing", async () => {
      await ready()
      const lag: Lag = { reading: known(0), calls: 0 }
      const app = buildApp(() => driver.provider(replicaReadSource(lagPort(lag))))
      for (const query of [`${BOUNDED}&maxLagMs=999`, `${BOUNDED}&maxLagMs=-1`, `${BOUNDED}&maxLagMs=1e3`, `${BOUNDED}`, "consistency=bogus", "consistency=transaction", `${BOUNDED}&maxLagMs=5000&fallbackToPrimary=true`, "consistency=session"]) {
        const response = await app.list(query)
        expect(response.status, query).toBe(400)
        expect(((await response.json()) as { code: string }).code).toBe("VALIDATION_ERROR")
      }
      expect((await app.detail(`${BOUNDED}&maxLagMs=499`)).status).toBe(400)
      expect(lag.calls).toBe(0)
    })

    if (driver.replicas) {
      it("serves from a replica whose lag is within the bound, and reports the lag it was proven within", async () => {
        await ready()
        const lag: Lag = { reading: known(120), calls: 0 }
        const app = buildApp(() => driver.provider(replicaReadSource(lagPort(lag))))
        const list = await app.list(`${BOUNDED}&maxLagMs=1000`)
        expect(list.status).toBe(200)
        expect(await rowsOf(list)).toEqual([ROW_ID])
        expect(source(list)).toEqual(["replica", null])
        expect(lagHeader(list)).toBeGreaterThanOrEqual(120)
        expect(lagHeader(list)).toBeLessThanOrEqual(1000)
        const detail = await app.detail(`${BOUNDED}&maxLagMs=500`)
        expect(detail.status).toBe(200)
        expect(source(detail)).toEqual(["replica", null])
        expect(lag.calls).toBe(2)
      })

      it("answers a retryable 503 when the replica's lag exceeds the bound or is unknown, and never reads", async () => {
        await ready()
        for (const [reading, code] of [[known(60_000), "READ_LAG_EXCEEDED"], [{ kind: "unknown" } as const, "READ_LAG_UNKNOWN"]] as const) {
          const app = buildApp(() => driver.provider(replicaReadSource(lagPort({ reading, calls: 0 }))))
          for (const response of [await app.list(`${BOUNDED}&maxLagMs=1000`), await app.detail(`${BOUNDED}&maxLagMs=500`)]) {
            expect(response.status).toBe(503)
            expect(response.headers.get("retry-after")).toBe("1")
            expect(response.headers.get("x-xonava-read-source")).toBeNull()
            expect(await response.json()).toMatchObject({ code })
          }
        }
      })

      it("refuses what a replica cannot prove: strong is a server fault, eventual is served by the replica", async () => {
        await ready()
        const app = buildApp(() => driver.provider(replicaReadSource(lagPort({ reading: known(0), calls: 0 }))))
        expect((await app.list("consistency=strong")).status).toBe(500)
        const eventual = await app.list("consistency=eventual")
        expect(eventual.status).toBe(200)
        expect(source(eventual)).toEqual(["replica", null])
      })

      describe("routed through a TrustedPersistenceRouter", () => {
        const caps = {
          primary: { readConsistency: ["strong", "session", "eventual", "bounded-stale"], topology: "primary", writable: true, localTransactions: false },
          replica: { readConsistency: ["eventual", "bounded-stale"], topology: "replica", writable: false, localTransactions: false },
        } as const
        const routedApp = (lag: Lag) => {
          const router = new TrustedPersistenceRouter({
            primary: { capabilities: caps.primary as never, resolve: ({ scope }) => scoped(driver.provider(primaryReadSource()), scope) as never },
            replica: { capabilities: caps.replica as never, lag: lagPort(lag), resolve: ({ scope }) => scoped(driver.provider(replicaReadSource(lagPort(lag))), scope) as never },
          })
          return buildApp(() => driver.provider(primaryReadSource()), async ({ context, declaration }) => {
            const routed = await router.resolveRead({ scope: context.scope, sources: ["replica", "primary"] as never, consistency: declaration })
            return { persistence: routed.provider, selection: routed.selection }
          })
        }

        it("serves from the replica while it is within the bound", async () => {
          await ready()
          const app = routedApp({ reading: known(50), calls: 0 })
          const list = await app.list(`${BOUNDED}&maxLagMs=1000`)
          expect(list.status).toBe(200)
          expect(await rowsOf(list)).toEqual([ROW_ID])
          expect(source(list)).toEqual(["replica", null])
          expect(lagHeader(list)).toBeGreaterThanOrEqual(50)
        })

        it("falls back to the primary only on the route that allows it", async () => {
          await ready()
          for (const reading of [known(60_000), { kind: "unknown" } as const]) {
            const app = routedApp({ reading, calls: 0 })
            const list = await app.list(`${BOUNDED}&maxLagMs=1000`)
            expect(list.status).toBe(503)
            expect(((await list.json()) as { code: string }).code).toBe(reading.kind === "unknown" ? "READ_LAG_UNKNOWN" : "READ_LAG_EXCEEDED")
            const detail = await app.detail(`${BOUNDED}&maxLagMs=500`)
            expect(detail.status).toBe(200)
            expect(source(detail)).toEqual(["primary", "primary"])
            expect(lagHeader(detail)).toBe(0)
          }
        })

        it("routes the class a caller asked for: strong goes to the primary", async () => {
          await ready()
          const app = routedApp({ reading: known(0), calls: 0 })
          expect(source(await app.list("consistency=strong"))).toEqual(["primary", null])
          expect(source(await app.list("consistency=eventual"))).toEqual(["replica", null])
        })
      })
    } else {
      it("has a single source: bounded-stale is served by it with zero lag, never as a fallback, and a source that proves less is refused", async () => {
        await ready()
        const app = primaryApp()
        const list = await app.list(`${BOUNDED}&maxLagMs=1000`)
        expect(list.status).toBe(200)
        expect(source(list)).toEqual(["primary", null])
        expect(lagHeader(list)).toBe(0)
        // A provider left on the default proves `strong` only: a weaker class is not served "best effort".
        const unproven = buildApp(() => driver.provider())
        expect((await unproven.list(`${BOUNDED}&maxLagMs=1000`)).status).toBe(500)
        expect((await unproven.list("consistency=strong")).status).toBe(200)
        // Routed over its one source, a read is served by the primary and is not a fallback.
        const router = new TrustedPersistenceRouter({ primary: { capabilities: { readConsistency: ["strong", "session", "eventual", "bounded-stale"], topology: "primary", writable: true, localTransactions: false } as never, resolve: ({ scope }) => scoped(driver.provider(primaryReadSource()), scope) as never } })
        const routed = buildApp(() => driver.provider(), async ({ context, declaration }) => {
          const result = await router.resolveRead({ scope: context.scope, sources: ["primary"] as never, consistency: declaration })
          return { persistence: result.provider, selection: result.selection }
        })
        const detail = await routed.detail(`${BOUNDED}&maxLagMs=500`)
        expect(detail.status).toBe(200)
        expect(source(detail)).toEqual(["primary", null])
        expect((await routed.list("consistency=transaction")).status).toBe(400)
      })
    }
  })
}
