import { crudIdempotencyMode, crudVersionField, resolveCrudRoutes, type CrudIdempotencyMode } from "../openapi/crudRoutes"
import type { CrudAction } from "../openapi/errorResponses"
import type { CrudClientResources } from "./types"

export type CrudClientOutcome = "record" | "outside-read-scope" | "page" | "deleted"

/**
 * One operation the client exposes, derived from the same route resolution the OpenAPI generator uses. The client sends exactly
 * these requests, and `docs/spec/openapi.md` requires the document to describe the same ones.
 */
export interface CrudClientOperation {
  /** The key of the resource in the object given to `createCrudClient`. */
  readonly resource: string
  readonly action: CrudAction
  /** The client method that runs it: `list`, `get`, `create`, `update` or `delete`. */
  readonly method: "list" | "get" | "create" | "update" | "delete"
  /** `<moduleKey>.<action>`: the document's `operationId`. */
  readonly operationId: string
  readonly routeKey: string
  /** `public`: the route is anonymous, so the client sends no credentials or default headers to it. */
  readonly exposure: "authenticated" | "public"
  readonly httpMethod: string
  /** The path template, with `{id}` for the record id: the document's path key. */
  readonly path: string
  /** The operation's idempotency policy. `Idempotency-Key` is sent only for `"required"`; reads have none. */
  readonly idempotency: CrudIdempotencyMode | undefined
  /** `If-Match` is sent with the record version. */
  readonly versioned: boolean
  /** The status of a successful response, and what the client decodes it to. */
  readonly successStatus: number
  readonly outcomes: readonly CrudClientOutcome[]
}

const METHOD_NAME: Readonly<Record<CrudAction, CrudClientOperation["method"]>> = { list: "list", detail: "get", create: "create", update: "update", delete: "delete" }
const SUCCESS: Readonly<Record<CrudAction, { readonly status: number; readonly outcomes: readonly CrudClientOutcome[] }>> = {
  list: { status: 200, outcomes: ["page"] },
  detail: { status: 200, outcomes: ["record"] },
  create: { status: 201, outcomes: ["record", "outside-read-scope"] },
  update: { status: 200, outcomes: ["record", "outside-read-scope"] },
  delete: { status: 200, outcomes: ["deleted"] },
}

/** The operations the client exposes for these resources: one per route the entities enable. */
export function describeCrudClient(resources: CrudClientResources, idempotencyModeOf: (action: CrudAction) => CrudIdempotencyMode | undefined = crudIdempotencyMode): readonly CrudClientOperation[] {
  const operations: CrudClientOperation[] = []
  for (const [resource, mounted] of Object.entries(resources)) {
    const versionField = crudVersionField(mounted.definition)
    for (const route of resolveCrudRoutes(mounted)) {
      const { action } = route
      operations.push({
        resource,
        action,
        method: METHOD_NAME[action],
        operationId: `${mounted.definition.moduleKey}.${action}`,
        routeKey: route.routeKey,
        exposure: route.exposure,
        httpMethod: route.method,
        path: route.path,
        idempotency: idempotencyModeOf(action),
        versioned: (action === "update" || action === "delete") && versionField !== undefined,
        successStatus: SUCCESS[action].status,
        outcomes: SUCCESS[action].outcomes,
      })
    }
  }
  return operations
}
