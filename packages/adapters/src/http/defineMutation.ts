import { ConfigurationError, type RequestContext } from "@xonava/core/domain"
import type { IdempotencyResourceIdentity } from "@xonava/core/events"
import { resolveOperationIdempotencyPolicy, type OperationDefinition } from "@xonava/core/operation"
import type { ReadOnlyPersistenceProvider } from "@xonava/core/persistence"
import { isContentNode } from "../openapi/contractSchema"
import type { RouteContract, RouteParams, RouteQuery } from "../openapi/routeContract"
import type { MutationChanges } from "./declaredChanges"
import { assertRouteDeclaration, assertWholeNumber, declaredContract, frozenRouteSettings, isObject, ROUTE_DECLARATION_KEYS, type RouteDeclaration } from "./routeDeclaration"
import type { RouteRequestBody } from "./routeRequest"
import { assertWriteAction } from "./writeRoute"

/** The validated input of a mutation: what its contract declares, typed. `body` is `undefined` when the contract takes none. */
export interface MutationInput<TContract extends RouteContract = RouteContract> {
  readonly params: RouteParams<TContract>
  readonly query: RouteQuery<TContract>
  readonly body: RouteRequestBody<TContract>
}

export type MutationDeclaration<TContract extends RouteContract = RouteContract, TInput = any, TResult = any, TExisting extends object = any> = RouteDeclaration<TContract> & {
  /** The work, with its own authorization, atomicity and idempotency. What it returns is the answer: only what `output` declares is sent. */
  readonly operation: OperationDefinition<TInput, TResult>
  /** Turns the validated request into the input of the operation. `existing` is what `loadExisting` returned. */
  readonly toInput: (args: { readonly input: MutationInput<TContract>; readonly existing: TExisting | undefined; readonly context: RequestContext; readonly request: Request }) => TInput | Promise<TInput>
  /** Reads the record the mutation is about, before the operation starts. `persistence` is read only, and limited to the caller's tenant on a tenant route. */
  readonly loadExisting?: (args: { readonly input: MutationInput<TContract>; readonly context: RequestContext; readonly persistence: ReadOnlyPersistenceProvider }) => Promise<TExisting | undefined>
  /** Names the record that is written, for the receipt of the commit. Needed when the operation is idempotent. */
  readonly resource?: (args: { readonly input: TInput; readonly context: RequestContext }) => IdempotencyResourceIdentity
  /** The answer to a retry whose first attempt committed and then stopped. `null`: the record is gone. Needed when the operation is idempotent. */
  readonly recover?: (args: { readonly resource: IdempotencyResourceIdentity; readonly context: RequestContext; readonly persistence: ReadOnlyPersistenceProvider }) => Promise<TResult | null>
  /** The entities it changes. After the commit their cached answers are cleared, and then live clients are told. */
  readonly changes?: MutationChanges<MutationInput<TContract>>
  /** The largest request body, in bytes. Default 1 MiB. */
  readonly maxBodyBytes?: number
}

declare const MUTATION: unique symbol
/** A mutation declared with {@link defineMutation}. */
export type DefinedMutation<TContract extends RouteContract = RouteContract> = MutationDeclaration<TContract> & { readonly [MUTATION]: true }

const mutations = new WeakSet<object>()

/** Whether `value` was made by {@link defineMutation}. */
export function isDefinedMutation(value: unknown): value is DefinedMutation<any> {
  return typeof value === "object" && value !== null && mutations.has(value)
}

const KEYS: ReadonlySet<string> = new Set([...ROUTE_DECLARATION_KEYS, "operation", "toInput", "loadExisting", "resource", "recover", "changes", "maxBodyBytes"])
/** Ceiling: the body is held in memory while it is checked. */
export const MAX_MUTATION_BODY_BYTES = 64 * 1024 * 1024

/**
 * Declares a custom write once: its route, who may call it, what it does and what it changes. Everything that can be wrong with the
 * declaration is refused here, at startup. Build the handler with `createMutationHandler(runtime, mutation)`.
 */
export function defineMutation<const TContract extends RouteContract, TInput, TResult, TExisting extends object = Record<string, unknown>>(declaration: MutationDeclaration<TContract, TInput, TResult, TExisting>): DefinedMutation<TContract> {
  const { contract, where } = declaredContract("defineMutation", "Mutation", declaration, KEYS)
  const { operation, changes, maxBodyBytes } = declaration
  if (contract.method === "GET") throw new ConfigurationError(`${where} has a GET contract, but a mutation changes something and a GET may be repeated or prefetched. Fix: use POST, PUT, PATCH or DELETE, or defineRead for a read.`)
  if (contract.exposure !== "authenticated") throw new ConfigurationError(`${where} has a public contract, and a write always needs a signed-in caller. Fix: use an authenticated contract.`)
  if (contract.body !== undefined && isContentNode(contract.body.node)) throw new ConfigurationError(`${where} takes a ${contract.body.node.kind} body, but a mutation reads JSON so that a retry can be compared with the first request. Fix: declare a JSON body.`)
  if (isContentNode(contract.output.node) && contract.output.node.kind !== "empty") throw new ConfigurationError(`${where} answers with ${contract.output.node.kind} content, but a mutation answers with JSON so that a retry gets the same answer. Fix: declare a JSON output, or empty().`)
  if (Object.keys(contract.responseHeaders).length > 0) throw new ConfigurationError(`${where} declares responseHeaders, which a mutation cannot send, so its contract would be wrong. Fix: put the values in the output.`)
  assertRouteDeclaration(where, declaration)
  assertWriteAction(declaration.moduleKey, declaration.action)
  if (!isObject(operation) || typeof operation.key !== "string" || operation.key.trim() === "") throw new ConfigurationError(`${where} has no operation, so it could do nothing. Fix: add operation: { key, kind: "mutation", idempotency, authorization, execute }.`)
  const idempotency = resolveOperationIdempotencyPolicy(operation as OperationDefinition<TInput, TResult>)
  if (idempotency === undefined) throw new ConfigurationError(`${where}: its operation is not a mutation. Fix: use kind: "mutation", or defineRead for a read.`)
  if (idempotency.mode !== contract.idempotency) throw new ConfigurationError(`${where} and its operation disagree about idempotency ("${String(contract.idempotency)}" and "${idempotency.mode}"), so the API document would be wrong. Fix: use the same mode on both.`)
  if (typeof declaration.toInput !== "function") throw new ConfigurationError(`${where} has no toInput function, so its operation would get no input. Fix: add toInput: ({ input }) => ...`)
  for (const name of ["loadExisting", "resource", "recover"] as const) {
    if (declaration[name] !== undefined && typeof declaration[name] !== "function") throw new ConfigurationError(`${where}: ${name} must be a function. Fix: correct it, or leave it out.`)
  }
  if (idempotency.mode !== "forbidden" && (!declaration.resource || !declaration.recover)) {
    throw new ConfigurationError(`${where} is idempotent but has no resource and recover, so a retry of a write that committed and then stopped would have no answer. Fix: add resource, which names the record, and recover, which reads the answer again.`)
  }
  if (idempotency.mode === "derived" && declaration.loadExisting) throw new ConfigurationError(`${where} derives its idempotency key from its input, so the input cannot depend on loadExisting: a retry whose record is gone could not be recognised. Fix: read the record inside the operation, or use idempotency mode "required".`)
  if (changes !== undefined && typeof changes !== "function" && !Array.isArray(changes)) throw new ConfigurationError(`${where}: changes must be a list of entities, or a function. Fix: use changes: [orders].`)
  if (maxBodyBytes !== undefined) assertWholeNumber(`${where}: maxBodyBytes`, maxBodyBytes, MAX_MUTATION_BODY_BYTES)

  const mutation = Object.freeze({
    ...declaration,
    ...frozenRouteSettings(declaration),
    // The operation is not copied: core recognises some operations by identity.
    ...(Array.isArray(changes) ? { changes: Object.freeze([...changes as readonly unknown[]]) } : {}),
  })
  mutations.add(mutation)
  return mutation as unknown as DefinedMutation<TContract>
}
