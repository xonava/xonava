import { describe, expect, it } from "vitest"
import { Predicate, bindAbacSecurityDigest, type PredicateNode, type RequestContext } from "@xonava/core/domain"
import type { EntityDescriptor, PersistenceProvider } from "@xonava/core/persistence"
import { loadCommittedRecord } from "../../../adapters/src/http/committedRecord.js"
import { normalizeCrudRequest } from "../../../adapters/src/http/crudHandlers/shared.js"
import { internalRepositoryForDescriptor } from "../../../adapters/src/repository/dynamicRepository.js"
import { canonicalRequestNormalization, trustedSession } from "../../../adapters/src/http/__tests__/canonicalRequest.js"

/**
 * The response of a create or update is built from the row the write returned when the scopes provably admit it, and from a re-read
 * otherwise. Both must give the same answer: same record, same masks and omissions, same outcome. Each case writes through the real
 * repository (so database defaults, a generated column, a clock-filled timestamp and the framework-managed version come back from the
 * database), then builds the response both ways and compares the serialized results byte for byte.
 * Create and update responses never carry `include` relations (only list and detail read them), so that case has nothing to compare.
 */
export type WriteResponseParityDriver = {
  /** Provider whose registry maps `wrpItem` to a table (id, tenant_id, owner_id, name, secret, status, created_at, upper_name, version). */
  provider(): PersistenceProvider
}

type Row = { id: string; tenantId: string; ownerId: string; name: string; secret: string; status: string; createdAt: Date | string; upperName: string; version: number }
export const WRITE_PARITY_ENTITY = "wrpItem"
export const writeParityDescriptor: EntityDescriptor<Row> = {
  name: WRITE_PARITY_ENTITY, primaryKey: "id", tenantField: "tenantId", versionField: "version",
  fields: { id: { type: "string" }, tenantId: { type: "string" }, ownerId: { type: "string" }, name: { type: "string" }, secret: { type: "string" }, status: { type: "string" }, createdAt: { type: "datetime" }, upperName: { type: "string" }, version: { type: "number" } },
}
const MODULE = "wrp.items"

async function bundleFor(options: { scope?: PredicateNode; fieldRead?: Record<string, string> }) {
  return bindAbacSecurityDigest({
    mode: "tenant", moduleKey: MODULE,
    policies: [{
      source: { policyId: "p1", scopeType: "tenant_default" as const }, moduleKey: MODULE, effect: "allow", priority: 1,
      payload: {
        actions: ["read"], capabilities: [],
        conditions: { version: 2, systemScope: { logic: "AND", conditions: [] }, userFilters: { logic: "AND", conditions: [] } },
        ...(options.fieldRead ? { fieldAccess: { read: options.fieldRead } } : {}),
      },
      compiledConditions: options.scope ?? Predicate.alwaysTrue(),
    }],
    context: { tenantId: "tenant-1" }, defaultEffect: "deny", fieldCatalog: {},
  } as never)
}

async function requestContext(): Promise<RequestContext> {
  return normalizeCrudRequest({
    request: new Request("https://example.test/items/x"), routeKey: "detail",
    normalization: canonicalRequestNormalization(trustedSession({ kind: "tenant", tenantId: "tenant-1" }, "actor-1"), MODULE),
    requestId: "req-1", correlationId: "corr-1",
  })
}

const CASES: ReadonlyArray<readonly [string, { scope?: PredicateNode; fieldRead?: Record<string, string> }, "record" | "outside-read-scope"]> = [
  ["no field overrides, unconditional read scope", {}, "record"],
  ["masked and omitted fields (an allowlist with a mask)", { fieldRead: { id: "allow", tenantId: "allow", ownerId: "mask", name: "mask", status: "allow", createdAt: "allow", upperName: "allow", version: "allow" } }, "record"],
  ["a row-level read scope that admits the row", { scope: Predicate.and(Predicate.eq("ownerId", "actor-1"), Predicate.eq("status", "new")) }, "record"],
  ["a row-level read scope on a database-filled column", { scope: Predicate.gte("upperName", "A") }, "record"],
  ["a row-level read scope that excludes the row", { scope: Predicate.eq("ownerId", "someone-else") }, "outside-read-scope"],
]

export function defineWriteResponseParitySuite(label: string, driver: WriteResponseParityDriver): void {
  describe(`${label} write response parity (written row against forced read-back)`, () => {
    for (const [name, policy, expected] of CASES) {
      it(`create and update answer identically either way: ${name}`, async () => {
        const abac = await bundleFor(policy)
        const context = await requestContext()
        const provider = driver.provider()
        const id = `wrp-${label}-${Math.random().toString(36).slice(2, 10)}`
        const answer = async (tx: PersistenceProvider, written: Row | undefined, version: number) => {
          const reads = { count: 0 }
          const counted = Object.create(tx) as PersistenceProvider
          counted.repository = ((entity: never) => {
            const repository = (tx.repository as unknown as (e: never) => Record<string, unknown>)(entity)
            return new Proxy(repository, { get: (target, key) => key === "findMany" ? (...args: unknown[]) => { reads.count += 1; return (target.findMany as (...a: unknown[]) => unknown)(...args) } : target[key as string] })
          }) as never
          const loaded = await loadCommittedRecord({
            entity: writeParityDescriptor, moduleKey: MODULE, context, persistence: counted, adapterDeps: { resolveAbacBundle: async () => abac },
            entityScope: { kind: "tenant" }, id, committedVersion: version, ...(written ? { written } : {}),
          })
          return { loaded, reads: reads.count }
        }
        const check = async (tx: PersistenceProvider, written: Row) => {
          const fast = await answer(tx, written, written.version)
          const reread = await answer(tx, undefined, written.version)
          expect(fast.loaded.kind).toBe(expected)
          expect(JSON.stringify(fast.loaded)).toBe(JSON.stringify(reread.loaded))
          expect(reread.reads).toBeGreaterThan(0)
          // The written row is used when the scopes admit it; a row the scope excludes is always read back.
          if (expected === "record") expect(fast.reads, "no second read").toBe(0)
          else expect(fast.reads).toBeGreaterThan(0)
        }
        const work = async (tx: PersistenceProvider) => {
          const repository = internalRepositoryForDescriptor(tx, writeParityDescriptor) as unknown as {
            insert(row: Record<string, unknown>): Promise<Row>
            updateOneWhereReturning(filter: unknown, patch: Record<string, unknown>, options?: unknown): Promise<Row | null>
          }
          const created = await repository.insert({ id, tenantId: "tenant-1", ownerId: "actor-1", name: "first", secret: "s3cret" })
          await check(tx, created)
          const updated = await repository.updateOneWhereReturning(Predicate.and(Predicate.eq("id", id), Predicate.eq("tenantId", "tenant-1")), { name: "second" }, { optimisticConcurrency: { expectedVersion: created.version } })
          expect(updated).not.toBeNull()
          await check(tx, updated!)
        }
        if (provider.capabilities.interactiveTransactions) await (provider as unknown as { runInTransaction(w: (tx: PersistenceProvider) => Promise<void>): Promise<void> }).runInTransaction(work)
        else await work(provider)
      })
    }
  })
}
