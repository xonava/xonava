import { ConfigurationError, type RequestContext } from "@xonava/core/domain"
import { withSchemaGuard } from "@xonava/core/bootstrap"
import { createReadOnlyPersistenceProvider, type ReadOnlyPersistenceProvider } from "@xonava/core/persistence"
import { assertFrameworkAdapterDeps } from "../server"
import type { RouteContract } from "../openapi/routeContract"
import type { CrudRuntime } from "./crud"
import { withScopedPersistence } from "./crudHandlers/shared"
import type { CustomRouteHandler } from "./createReadHandler"
import { compileDeclaredAnswer } from "./declaredAnswer"
import { isDefinedMutation, type DefinedMutation, type MutationInput } from "./defineMutation"
import { frameworkJson } from "./handleFrameworkCoreError"
import { withRequestScopedAbacBundle } from "./requestScopedAbac"
import { compileRouteDeclaration } from "./routeDeclaration"
import { assertIdempotencyPort } from "./routePorts"
import { createWriteRoute, resolveCsrfRequired, type ScopedFrameworkValidatedContext } from "./writeRoute"

/**
 * Builds the handler of a mutation declared with `defineMutation`, on the same runtime `CRUD()` takes. It runs on the path of the
 * generated writes: the same admission, idempotency, commit receipt, cache clearing and live signal.
 */
export function createMutationHandler(runtime: CrudRuntime, mutation: DefinedMutation<any>): CustomRouteHandler {
  if (!isDefinedMutation(mutation)) throw new ConfigurationError("createMutationHandler() needs a mutation made by defineMutation(), because a copy or a cast was never checked. Fix: pass the object defineMutation() returned.")
  assertFrameworkAdapterDeps(runtime.adapterDeps)
  const contract = mutation.contract as RouteContract
  const { operation, loadExisting, resource, recover, changes, maxBodyBytes } = mutation
  const where = `Mutation "${contract.operationId}"`
  const { binding, rateLimit, rateLimitName, gates } = compileRouteDeclaration(where, mutation, runtime)
  if (binding.operationKey !== operation.key) throw new ConfigurationError(`${where}: its route binding is bound to the operation "${binding.operationKey}", but the mutation runs "${operation.key}", so every request would be refused. Fix: use bindRoute(runtime, mutation).`)
  if (contract.csrf !== resolveCsrfRequired(runtime.scope)) throw new ConfigurationError(`${where} and the runtime disagree about the CSRF check, so the API document would be wrong. Fix: set csrf on the contract to ${String(resolveCsrfRequired(runtime.scope))}, or change scope.csrfRequired.`)
  if (contract.idempotency !== "forbidden") assertIdempotencyPort(where, runtime)

  const toAnswer = compileDeclaredAnswer(where, contract)
  const inputOf = (validated: ScopedFrameworkValidatedContext) => ({ params: validated.validatedParams, query: validated.validatedQuery, body: validated.validatedBody }) as MutationInput
  const readOnly = (context: RequestContext): ReadOnlyPersistenceProvider => createReadOnlyPersistenceProvider(withScopedPersistence(context, runtime.createPersistence(context)))
  const capability = mutation.skipCapabilityCheck === true ? { skipCapabilityCheck: true as const } : { customCapabilityKey: mutation.customCapabilityKey! }

  const handle = createWriteRoute<unknown, unknown, object>({
    adapterDeps: withRequestScopedAbacBundle(runtime.adapterDeps),
    requestNormalization: runtime.requestNormalization,
    scope: runtime.scope,
    moduleKey: mutation.moduleKey,
    action: mutation.action,
    routeKey: contract.operationId,
    contract,
    ...(maxBodyBytes === undefined ? {} : { validation: { bodyMaxBytes: maxBodyBytes } }),
    rateLimit,
    rateLimitName,
    gates,
    getCacheAdapter: runtime.getCacheAdapter,
    runtimeCapabilities: runtime.runtimeCapabilities ?? { deferredExecution: false, cache: false },
    ...(runtime.auditSinkFactory ? { auditSinkFactory: runtime.auditSinkFactory } : {}),
    ...(runtime.outboxSinkFactory ? { outboxSinkFactory: runtime.outboxSinkFactory } : {}),
    ...(runtime.live ? { live: runtime.live } : {}),
    createPersistence: runtime.createPersistence,
    definition: operation,
    resolveInput: async ({ request, validated, context, existing }) => await mutation.toInput({ input: inputOf(validated), existing, context, request }),
    ...(loadExisting ? { resolveExistingRecord: ({ validated, context }) => loadExisting({ input: inputOf(validated), context, persistence: readOnly(context) }) } : {}),
    ...(resource ? { resolveResourceIdentity: resource } : {}),
    ...(recover ? { recoverCommittedResponse: ({ resource: committed, context }) => recover({ resource: committed, context, persistence: readOnly(context) }) } : {}),
    ...(changes === undefined ? {} : { changes }),
    toResponse: (result) => contract.output.node.kind === "empty" ? new Response(null, { status: contract.successStatus }) : frameworkJson(toAnswer(result), { status: contract.successStatus }),
    ...capability,
  })
  const guarded = withSchemaGuard({ mutate: handle }, runtime.schemaGuard)
  return (request, context) => guarded.mutate(request, context)
}
