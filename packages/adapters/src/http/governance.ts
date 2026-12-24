import { observeHttpHandlers, type HttpObservability } from "./httpTelemetry"
import { z } from "zod"
import { ConfigurationError, ValidationError, type RequestContext } from "@xonava/core/domain"
import type { ErasureProgress, ExportProgress, GovernanceManagement, GovernanceRequest, LegalHoldTarget } from "@xonava/core/governance"
import { createFrameworkErrorHandler, frameworkJson, type FrameworkErrorHandlerOptions } from "./handleFrameworkCoreError"
import { parseJsonBodySafely } from "./requestBody"

export interface GovernanceHandlerOptions extends FrameworkErrorHandlerOptions, HttpObservability {
  readonly management: GovernanceManagement
  /**
   * The request context of a management call: normally `resolveEndpointRequestContext` with your normalization, which also
   * authenticates the caller. The module then asks its `authorize` function for the action.
   */
  readonly resolveContext: (request: Request) => Promise<RequestContext>
  /** Run before every write, as for CRUD handlers. */
  readonly assertValidCsrf: (request: Request) => void | Promise<void>
}

export interface GovernanceHandlers {
  listHolds(request: Request): Promise<Response>
  placeHold(request: Request): Promise<Response>
  releaseHold(request: Request, params: { readonly id: string }): Promise<Response>
  requestExport(request: Request): Promise<Response>
  requestErasure(request: Request): Promise<Response>
  getRequest(request: Request, params: { readonly id: string }): Promise<Response>
}

const MAX_BODY_BYTES = 16 * 1024
const text = z.string().min(1).max(1000)
const targetBody = z.strictObject({ kind: z.string(), entity: text.optional(), id: text.optional(), subjectType: text.optional(), subjectId: text.optional() })
const holdBody = z.strictObject({ target: targetBody, reason: text })
const releaseBody = z.strictObject({ reason: text })
const subjectBody = z.strictObject({ subjectType: text, subjectId: text, reason: text })
const exportBody = subjectBody.extend({ full: z.boolean().optional() })

async function bodyOf<T>(request: Request, schema: z.ZodType<T>): Promise<T> {
  const body = await parseJsonBodySafely<T>(request, schema, MAX_BODY_BYTES)
  if (body === undefined || body === null) throw new ValidationError("A JSON body is required.")
  return body
}

/**
 * A request as its caller sees it. The module has already checked the export (or erase) action for this request, so an export
 * names its files; the working cursor is never sent.
 */
function view(request: GovernanceRequest): Record<string, unknown> {
  const { progress, revision: _revision, tenantId: _tenantId, ...rest } = request
  if (request.kind === "export") {
    const { manifestKey, parts } = progress as unknown as ExportProgress
    return { ...rest, files: { ...(manifestKey === undefined ? {} : { manifestKey }), parts: parts.map(({ key, rows, sha256 }) => ({ key, rows, sha256 })) } }
  }
  const { entities, framework, keyDestroyed, frameworkScrubbed, exportObjectsDeleted, detail } = progress as unknown as ErasureProgress
  return { ...rest, report: { entities, framework, keyDestroyed, frameworkScrubbed, exportObjectsDeleted, ...(detail === undefined ? {} : { detail }) } }
}

/** Ready-made handlers for holds and subject requests. Route them yourself; every answer is `Cache-Control: no-store`. */
export function createGovernanceHandlers(options: GovernanceHandlerOptions): GovernanceHandlers {
  const { management } = options
  if (typeof options.resolveContext !== "function" || typeof options.assertValidCsrf !== "function") {
    throw new ConfigurationError("Governance handlers require resolveContext and assertValidCsrf. Fix: pass both.")
  }
  const failure = createFrameworkErrorHandler(options)
  const answer = async (status: number, work: () => Promise<unknown>): Promise<Response> => {
    let response: Response
    try {
      response = frameworkJson(await work(), { status })
    } catch (error) {
      response = failure(error)
    }
    response.headers.set("cache-control", "no-store")
    return response
  }
  // Authentication comes first, so an unauthenticated caller learns nothing from how its body is judged.
  const read = (request: Request, work: (context: RequestContext) => Promise<unknown>) => answer(200, async () => work(await options.resolveContext(request)))
  const write = (request: Request, status: number, work: (context: RequestContext) => Promise<unknown>) => answer(status, async () => {
    const context = await options.resolveContext(request)
    await options.assertValidCsrf(request)
    return work(context)
  })

  return observeHttpHandlers(options, "governance", Object.freeze({
    listHolds: (request: Request) => read(request, async (context) => ({ items: await management.listHolds(context) })),
    placeHold: (request: Request) => write(request, 201, async (context) => {
      const body = await bodyOf(request, holdBody)
      return management.placeHold(context, { target: body.target as LegalHoldTarget, reason: body.reason })
    }),
    releaseHold: (request: Request, params: { readonly id: string }) => write(request, 200, async (context) =>
      management.releaseHold(context, { id: params.id, reason: (await bodyOf(request, releaseBody)).reason })),
    requestExport: (request: Request) => write(request, 202, async (context) => {
      const body = await bodyOf(request, exportBody)
      return view(await management.requestExport(context, { subjectType: body.subjectType, subjectId: body.subjectId, reason: body.reason, full: body.full === true }))
    }),
    requestErasure: (request: Request) => write(request, 202, async (context) => view(await management.requestErasure(context, await bodyOf(request, subjectBody)))),
    getRequest: (request: Request, params: { readonly id: string }) => read(request, async (context) => view(await management.getRequest(context, params.id))),
  }))
}
