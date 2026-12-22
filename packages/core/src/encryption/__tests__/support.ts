import { NotFoundError } from "../../domain/errors"
import { evaluatePredicate } from "../../domain/evaluatePredicate"
import type { PredicateNode } from "../../domain/predicate"
import type { EntityDescriptor } from "../../persistence/provider"
import type { QueryOptions } from "../../query/queryPlan"
import type { FieldKey, FieldKeyScope, FieldKeySource } from "../keys"

/** A versioned in-memory key source. Keys are derived from their id, so two stores with other seeds hold other keys. */
export function memoryKeys(seed = 1) {
  const versions = new Map<string, number>()
  const destroyed = new Set<string>()
  const lookups: string[] = []
  const previous: string[] = []
  const slot = (scope: FieldKeyScope) => `${scope.purpose}/${scope.tenantId ?? "-"}`
  const material = (scope: FieldKeyScope, version: number) => {
    const bytes = new Uint8Array(32)
    const text = `${seed}/${slot(scope)}/${version}`
    for (let index = 0; index < 32; index++) bytes[index] = (text.charCodeAt(index % text.length) * (index + 7)) % 256
    return bytes
  }
  const key = (scope: FieldKeyScope, version: number): FieldKey => ({ id: `v${version}`, material: material(scope, version) })
  const source: FieldKeySource = {
    async currentKey(scope, options) {
      lookups.push(`current ${slot(scope)}${options?.refresh ? " refresh" : ""}`)
      if (destroyed.has(slot(scope))) throw new NotFoundError("destroyed")
      return key(scope, versions.get(slot(scope)) ?? 1)
    },
    async keyById(scope, id) {
      lookups.push(`${id} ${slot(scope)}`)
      const version = Number(id.slice(1))
      if (destroyed.has(slot(scope)) || !/^v\d+$/.test(id) || version > (versions.get(slot(scope)) ?? 1)) throw new NotFoundError("unknown")
      return key(scope, version)
    },
    previousIndexKeyIds: () => previous,
  }
  return {
    source, lookups, previous,
    rotate: (name: string) => { versions.set(name, (versions.get(name) ?? 1) + 1) },
    destroy: (name: string) => { destroyed.add(name) },
  }
}

export interface Doc { id: string; tenantId: string; name: string; secret: string | null; secretIndex: string | null; note: unknown; version: number }

export const docEntity: EntityDescriptor<Doc> = {
  name: "doc", primaryKey: "id", tenantField: "tenantId", versionField: "version",
  fields: {
    id: { type: "string" }, tenantId: { type: "string" }, name: { type: "string" },
    secret: { type: "string", nullable: true, encrypted: { blindIndex: { field: "secretIndex" } } },
    secretIndex: { type: "string", nullable: true },
    note: { type: "custom", durableCodec: "json", nullable: true, encrypted: true },
    version: { type: "number" },
  },
}

export type Row = Record<string, unknown>

/** An in-memory repository with SQL's NULL semantics (`evaluatePredicate`) that records what it was asked. */
export function memoryRepository(rows: Row[] = []) {
  const calls: Array<{ method: string; args: unknown[] }> = []
  const match = (filter?: PredicateNode) => rows.filter((row) => !filter || evaluatePredicate(row, filter))
  const record = (method: string, args: unknown[]) => { calls.push({ method, args }) }
  const apply = (targets: Row[], data: Row) => { for (const row of targets) Object.assign(row, data, typeof row.version === "number" ? { version: row.version + 1 } : {}) }
  const repository = {
    async findById(id: unknown) { record("findById", [id]); const row = rows.find((item) => item.id === id); return row ? { ...row } : null },
    async findByIdForUpdate(id: unknown) { record("findByIdForUpdate", [id]); const row = rows.find((item) => item.id === id); return row ? { ...row } : null },
    async findOneWhere(filter: PredicateNode) { record("findOneWhere", [filter]); const row = match(filter)[0]; return row ? { ...row } : null },
    async countUpTo(filter: PredicateNode | undefined, limit: number) { record("countUpTo", [filter, limit]); return Math.min(limit, match(filter).length) },
    async findMany(options?: QueryOptions) {
      record("findMany", [options])
      let found = [...match(options?.filter)].sort((a, b) => String(a.id) < String(b.id) ? -1 : 1)
      const size = (options?.pagination as { pageSize?: number } | undefined)?.pageSize
      if (size !== undefined) found = found.slice(0, size)
      const fields = options?.projection?.fields
      return { rows: found.map((row) => fields ? Object.fromEntries(fields.map((field) => [field, row[field]])) : { ...row }), page: 1, pageSize: found.length }
    },
    async insert(data: Row) { record("insert", [data]); rows.push({ ...data }); return { ...data } },
    async bulkInsert(data: Row[]) { record("bulkInsert", [data]); rows.push(...data.map((row) => ({ ...row }))); return data.map((row) => ({ ...row })) },
    async update(id: unknown, data: Row, options?: unknown) { record("update", [id, data, options]); const targets = rows.filter((row) => row.id === id); apply(targets, data); return { ...targets[0] } },
    async updateOneWhere(filter: PredicateNode, data: Row, options?: unknown) { record("updateOneWhere", [filter, data, options]); const targets = match(filter).slice(0, 1); apply(targets, data); return { updatedCount: targets.length } },
    async updateOneWhereReturning(filter: PredicateNode, data: Row, options?: unknown) { record("updateOneWhereReturning", [filter, data, options]); const targets = match(filter).slice(0, 1); apply(targets, data); return targets[0] ? { ...targets[0] } : null },
    async updateManyWhere(filter: PredicateNode, data: Row, options?: unknown) { record("updateManyWhere", [filter, data, options]); const targets = match(filter); apply(targets, data); return targets.length },
    async delete(id: unknown) { record("delete", [id]); rows.splice(rows.findIndex((row) => row.id === id), 1) },
    async deleteWhere(filter: PredicateNode) { record("deleteWhere", [filter]); const targets = match(filter); for (const row of targets) rows.splice(rows.indexOf(row), 1); return { deletedCount: targets.length } },
    async stream() { return "a method the wrapper does not know" },
  }
  return { repository, rows, calls }
}
