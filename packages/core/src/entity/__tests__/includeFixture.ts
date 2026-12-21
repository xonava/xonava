import { defineEntity } from "../defineEntity"
import type { CompiledEntityDefinition } from "../compileEntity"
import type { IncludeBudget } from "../relations"
import { evaluatePredicate } from "../../domain/evaluatePredicate"
import type { PredicateNode } from "../../domain/predicate"
import type { AuthorizedIncludeReader, IncludeReadRequest } from "../includeExecutor"

type Def = CompiledEntityDefinition<any, any, any, any, any, any, any>

const readOnly = { routes: { create: false, update: false, delete: false } } as const

/** organization <- user -> posts (one-to-many) -> author (many-to-one, a cycle back to user). */
export function includeGraph(options: { readonly limits?: Partial<IncludeBudget>; readonly userIncludes?: readonly string[] } = {}) {
  const organization: Def = defineEntity({
    moduleKey: "test.organization",
    entity: { name: "organization", tenantField: "tenantId", fields: { id: { type: "string" }, tenantId: { type: "string" }, name: { type: "string" } } },
    entityScope: { kind: "tenant" }, policy: { skipCapabilityCheck: true }, cache: false, audit: false, ...readOnly,
  } as never)
  const user: Def = defineEntity({
    moduleKey: "test.user",
    entity: { name: "user", tenantField: "tenantId", fields: { id: { type: "string" }, tenantId: { type: "string" }, orgId: { type: "string", nullable: true }, name: { type: "string" }, ranking: { type: "number" } } },
    entityScope: { kind: "tenant" }, policy: { skipCapabilityCheck: true }, cache: false, audit: false, ...readOnly,
    relations: {
      org: { kind: "many-to-one", target: () => organization, localKey: "orgId", targetKey: "id" },
      org2: { kind: "many-to-one", target: () => organization, localKey: "orgId", targetKey: "id" },
      posts: { kind: "one-to-many", target: () => post, localKey: "id", targetKey: "authorId" },
    },
    includes: { list: options.userIncludes ?? ["org", "org2", "posts", "posts.author"], detail: options.userIncludes ?? ["org", "org2", "posts", "posts.author"] },
    ...(options.limits ? { includeLimits: options.limits } : {}),
  } as never)
  const post: Def = defineEntity({
    moduleKey: "test.post",
    entity: { name: "post", tenantField: "tenantId", fields: { id: { type: "string" }, tenantId: { type: "string" }, authorId: { type: "string" }, title: { type: "string" } } },
    entityScope: { kind: "tenant" }, policy: { skipCapabilityCheck: true }, cache: false, audit: false, ...readOnly,
    relations: { author: { kind: "many-to-one", target: () => user, localKey: "authorId", targetKey: "id" } },
  } as never)
  return { organization, user, post }
}

export type Row = Record<string, unknown>

/** An in-memory include reader over plain rows; counts lookups so tests can prove batching. */
export function memoryReader(data: Readonly<Record<string, readonly Row[]>>, options: { readonly deny?: ReadonlySet<string>; readonly pageSize?: number; readonly project?: (entity: string, row: Row) => Row; readonly filter?: (entity: string) => PredicateNode | undefined } = {}) {
  const requests: IncludeReadRequest[] = []
  const authorized: string[] = []
  const reader: AuthorizedIncludeReader = {
    authorize: (target) => {
      authorized.push(target.entity.name)
      if (options.deny?.has(target.entity.name)) throw new Error("denied")
    },
    readPage: (request) => {
      requests.push(request)
      const name = request.node.target.entity.name
      const scope = options.filter?.(name)
      const matching = (data[name] ?? [])
        .filter((row) => request.keys.some((key) => key instanceof Date ? key.getTime() === (row[request.node.targetKey] as Date | undefined)?.getTime?.() : key === row[request.node.targetKey]) && (!scope || evaluatePredicate(row, scope)))
        .sort((a, b) => String(a.id) < String(b.id) ? -1 : 1)
      const pageSize = Math.min(request.pageSize, options.pageSize ?? request.pageSize)
      const rows = matching.slice((request.page - 1) * pageSize, request.page * pageSize)
      return Promise.resolve({ pageSize, entries: rows.map((row) => ({ key: row[request.node.targetKey], row: options.project ? options.project(name, row) : { ...row } })) })
    },
  }
  return { reader, requests, authorized }
}
