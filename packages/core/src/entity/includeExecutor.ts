import { ConfigurationError, ValidationError } from "../domain/errors"
import type { IoContext } from "../operation/deadline"
import type { IncludeNode, IncludePlan } from "./includePlan"
import type { RelationTargetDefinition } from "./relations"

/** One page of a batched lookup the reader is asked to run against an included entity. */
export interface IncludeReadRequest {
  readonly node: IncludeNode
  /** Distinct, non-null key values to match against `node.targetKey`. At most the entity's `includeLimits.keysPerQuery` (default `INCLUDE_KEYS_PER_QUERY`). */
  readonly keys: readonly unknown[]
  /** 1-based page of the keyed result, ordered by the target's primary key. */
  readonly page: number
  readonly pageSize: number
  readonly io?: IoContext
}

/**
 * A row the caller may read. `key` is the durable value of `node.targetKey` (it groups the row under its parents and is
 * never exposed on its own); `row` is the representation the target's own read authorization produced.
 */
export interface IncludeReadEntry {
  readonly key: unknown
  readonly row: Readonly<Record<string, unknown>>
}

export interface IncludeReadPage {
  readonly entries: readonly IncludeReadEntry[]
  /** The page size the repository applied; it may be lower than requested. */
  readonly pageSize: number
}

/**
 * How an included entity is read. Every implementation applies the target's OWN read authorization (capability, row
 * predicates, readable fields, tenant or application scope) exactly as a direct read of that entity would; the executor
 * adds no authorization of its own and never reads through any other path.
 */
export interface AuthorizedIncludeReader {
  /**
   * Called once per distinct target before any row is read. It must throw (normally `ForbiddenError`) when the caller
   * may not read the target at all; the whole read then fails and nothing is returned.
   */
  authorize(target: RelationTargetDefinition): void | Promise<void>
  /** One page of authorized rows whose `node.targetKey` is one of `keys`. Rows the caller may not read are never returned. */
  readPage(request: IncludeReadRequest): Promise<IncludeReadPage>
}

export const INCLUDE_PAGE_SIZE = 100

type Row = Readonly<Record<string, unknown>>

/** A key compares by kind and value; `"1"` never matches `1` (relation planning already refuses mixed key types). */
function keyIdentity(value: unknown): string | undefined {
  switch (typeof value) {
    case "string": return `s:${value}`
    case "number": return Number.isFinite(value) ? `n:${String(value)}` : undefined
    case "boolean": return `b:${String(value)}`
    default:
      if (value instanceof Date) return Number.isFinite(value.getTime()) ? `d:${value.getTime()}` : undefined
      return undefined
  }
}

interface IncludeState { queries: number; rows: number }

function assertReader(reader: AuthorizedIncludeReader): void {
  if (!reader || typeof reader.authorize !== "function" || typeof reader.readPage !== "function") throw new ConfigurationError("An include reader must provide authorize() and readPage().")
}

/** A validated include plan whose targets the caller is authorized to read. Created only by `prepareIncludes`. */
export interface PreparedIncludes {
  readonly plan: IncludePlan
  /**
   * Attaches the included rows to `rows` and returns new rows (the inputs are never modified). Lookups are batched: one
   * per tree node and key chunk (and result page), never one per parent row. The budget is counted across the whole
   * tree and exhausted budgets fail the call closed (`ValidationError`).
   */
  attach<T extends Row>(rows: readonly T[], options?: { readonly io?: IoContext }): Promise<Array<T & Record<string, unknown>>>
}

/**
 * Authorizes every target of the plan (each distinct entity once, before any lookup) and returns the executor. A target
 * the reader refuses fails the whole read with the reader's error.
 */
export async function prepareIncludes(args: { readonly plan: IncludePlan; readonly reader: AuthorizedIncludeReader }): Promise<PreparedIncludes> {
  const { plan, reader } = args
  assertReader(reader)
  const targets = new Set<RelationTargetDefinition>()
  const collect = (nodes: readonly IncludeNode[]): void => { for (const node of nodes) { targets.add(node.target); collect(node.children) } }
  collect(plan.nodes)
  for (const target of targets) await reader.authorize(target)

  return Object.freeze({
    plan,
    attach: async <T extends Row>(rows: readonly T[], options: { readonly io?: IoContext } = {}): Promise<Array<T & Record<string, unknown>>> => {
      if (plan.nodes.length === 0 || rows.length === 0) return rows.map((row) => ({ ...row }))
      const state: IncludeState = { queries: 0, rows: 0 }
      return await attachNodes(rows, plan.nodes, plan, reader, state, options.io) as Array<T & Record<string, unknown>>
    },
  })
}

async function attachNodes(parents: readonly Row[], nodes: readonly IncludeNode[], plan: IncludePlan, reader: AuthorizedIncludeReader, state: IncludeState, io: IoContext | undefined): Promise<Row[]> {
  let current: Row[] = parents.map((row) => ({ ...row }))
  const { concurrency } = plan.budget
  if (concurrency <= 1 || nodes.length <= 1) {
    for (const node of nodes) current = await attachNode(current, node, plan, reader, state, io)
    return current
  }
  // Sibling relations read different keys of the same parents and each adds only its own property (a relation never shares a
  // field's name), so they can be read together and merged in plan order: the rows are exactly what the sequential loop builds.
  const attached = await runLimited(nodes.length, concurrency, (index) => attachNode(current, nodes[index]!, plan, reader, state, io))
  return current.map((row, rowIndex) => {
    const merged: Record<string, unknown> = { ...row }
    nodes.forEach((node, nodeIndex) => { merged[node.name] = attached[nodeIndex]![rowIndex]![node.name] })
    return merged
  })
}

/** Runs `count` tasks, at most `limit` at a time, starting them in order. Every started task finishes before this settles; the error of the lowest index is the one thrown, and no task starts after one has failed. */
async function runLimited<T>(count: number, limit: number, task: (index: number) => Promise<T>): Promise<T[]> {
  const results: T[] = new Array<T>(count)
  const errors: { index: number; error: unknown }[] = []
  let next = 0
  const worker = async (): Promise<void> => {
    while (errors.length === 0 && next < count) {
      const index = next++
      try { results[index] = await task(index) } catch (error) { errors.push({ index, error }) }
    }
  }
  await Promise.all(Array.from({ length: Math.min(limit, count) }, worker))
  if (errors.length > 0) throw errors.sort((a, b) => a.index - b.index)[0]!.error
  return results
}

async function attachNode(parents: Row[], node: IncludeNode, plan: IncludePlan, reader: AuthorizedIncludeReader, state: IncludeState, io: IoContext | undefined): Promise<Row[]> {
  const { budget } = plan
  const toMany = node.kind === "one-to-many"
  // Keys come from the representation the caller already holds: a parent whose key field the caller cannot read has no
  // related rows rather than a lookup that would reveal the hidden key.
  const distinct = new Map<string, unknown>()
  const parentKeys = parents.map((parent) => {
    if (!Object.hasOwn(parent, node.localKey)) return undefined
    const identity = keyIdentity(parent[node.localKey])
    if (identity !== undefined && !distinct.has(identity)) distinct.set(identity, parent[node.localKey])
    return identity
  })
  const entries: IncludeReadEntry[] = []
  const keys = [...distinct.values()]
  for (let offset = 0; offset < keys.length; offset += budget.keysPerQuery) {
    const chunk = keys.slice(offset, offset + budget.keysPerQuery)
    const wanted = new Set(chunk.map((key) => keyIdentity(key)!))
    for (let page = 1; ; page += 1) {
      if (state.queries >= budget.maxQueries) throw new ValidationError("include exceeds the maximum number of lookups")
      state.queries += 1
      const result = await reader.readPage({ node, keys: chunk, page, pageSize: budget.pageSize, ...(io ? { io } : {}) })
      if (!result || !Array.isArray(result.entries) || !Number.isSafeInteger(result.pageSize) || result.pageSize < 1 || result.entries.length > result.pageSize) {
        throw new ConfigurationError("An include reader returned a malformed page, so related rows cannot be attached. Fix: make the reader return { rows } with an array of records.")
      }
      state.rows += result.entries.length
      if (state.rows > budget.maxRows) throw new ValidationError("include exceeds the maximum number of related rows")
      for (const entry of result.entries) {
        const identity = entry && typeof entry === "object" ? keyIdentity(entry.key) : undefined
        if (identity === undefined || !wanted.has(identity) || entry.row === null || typeof entry.row !== "object") {
          // A reader that returns a row it was not asked for is broken; never attach it.
          throw new ConfigurationError("An include reader returned a row outside the requested keys, which could attach another parent's data. Fix: make the reader filter by exactly the requested keys.")
        }
        entries.push(entry)
      }
      if (result.entries.length < result.pageSize) break
    }
  }

  // Nested relations are attached to the related rows once, as one batch for the whole node.
  const related = node.children.length > 0 ? await attachNodes(entries.map((entry) => entry.row), node.children, plan, reader, state, io) : entries.map((entry) => entry.row)
  const byKey = new Map<string, Row[]>()
  entries.forEach((entry, index) => {
    const identity = keyIdentity(entry.key)!
    const group = byKey.get(identity)
    if (group) group.push(related[index]!)
    else byKey.set(identity, [related[index]!])
  })
  return parents.map((parent, index) => {
    const identity = parentKeys[index]
    const group = identity === undefined ? undefined : byKey.get(identity)
    if (toMany) {
      if ((group?.length ?? 0) > budget.maxFanout) throw new ValidationError("include exceeds the maximum number of related rows per parent")
      return { ...parent, [node.name]: group ? [...group] : [] }
    }
    if (group && group.length > 1) throw new ConfigurationError(`Relation "${node.path}" is ${node.kind} but matched more than one row, so one parent would get several. Fix: make the target key unique, or declare the relation as many.`)
    return { ...parent, [node.name]: group?.[0] ?? null }
  })
}
