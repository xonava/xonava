import { observeHttpHandlers, type HttpObservability } from "./httpTelemetry"
import { z } from "zod"
import type { CompiledRouteBinding } from "@xonava/core/bootstrap"
import { ConfigurationError, UnauthorizedError, ValidationError, type RequestContext } from "@xonava/core/domain"
import type { ApiKeyMetadata, IssuedApiKey, MachineIdentity } from "@xonava/core/machine-identity"
import type { TrustedFrameworkSession } from "../server/frameworkAdapterDeps.js"
import { createFrameworkErrorHandler, frameworkJson, type FrameworkErrorHandlerOptions } from "./handleFrameworkCoreError"
import { parseJsonBodySafely, parseUniqueQueryParameters } from "./requestBody"

/** The OpenAPI security scheme of an API key: pass it in `securitySchemes`. */
export const API_KEY_SECURITY_SCHEME = Object.freeze({
  type: "http" as const,
  scheme: "bearer",
  bearerFormat: "API key",
  description: "A service account API key in the `Authorization: Bearer` header. Never in the query string.",
})

export type SessionResolver = (args: { readonly request: Request; readonly route: CompiledRouteBinding }) => Promise<TrustedFrameworkSession | undefined>

const MAX_AUTHORIZATION_HEADER = 256

/**
 * A `resolveTrustedSession` for API keys, for the `normalization` of CRUD, write and custom handlers. It reads
 * `Authorization: Bearer` and nothing else. A bearer value with the key prefix is decided here and is never passed on:
 * a bad key is a 401, not a fall back to another login. Everything else goes to `fallback` (a cookie or token session),
 * or is no session.
 */
export function createApiKeySessionResolver(machineIdentity: MachineIdentity, options: { readonly fallback?: SessionResolver } = {}): SessionResolver {
  return async (args) => {
    const header = args.request.headers.get("authorization")
    const match = header === null ? null : /^bearer +/i.exec(header)
    const token = match === null ? undefined : header!.slice(match[0].length)
    if (token === undefined || !token.startsWith(`${machineIdentity.prefix}_`)) return options.fallback?.(args)
    if (header!.length > MAX_AUTHORIZATION_HEADER) throw new UnauthorizedError("Unauthenticated.")
    const { identity, scope } = await machineIdentity.authenticate(token)
    return { identity, scope }
  }
}

export interface MachineIdentityHandlerOptions extends FrameworkErrorHandlerOptions, HttpObservability {
  readonly machineIdentity: MachineIdentity
  /**
   * The request context of a management call: normally `resolveEndpointRequestContext` with your normalization, which also
   * authenticates the caller. The module then asks its `authorize` function for the action.
   */
  readonly resolveContext: (request: Request) => Promise<RequestContext>
  /** Run before every write, as for CRUD handlers. A caller that sends a bearer key carries no ambient credential. */
  readonly assertValidCsrf: (request: Request) => void | Promise<void>
}

export interface MachineIdentityHandlers {
  createAccount(request: Request): Promise<Response>
  listAccounts(request: Request): Promise<Response>
  setAccountStatus(request: Request, params: { readonly accountId: string }): Promise<Response>
  createKey(request: Request, params: { readonly accountId: string }): Promise<Response>
  listKeys(request: Request, params: { readonly accountId: string }): Promise<Response>
  rotateKey(request: Request, params: { readonly keyId: string }): Promise<Response>
  revokeKey(request: Request, params: { readonly keyId: string }): Promise<Response>
}

const MAX_BODY_BYTES = 16 * 1024
// The keys and their types are checked below and by the module; this only admits a JSON body.
const ANY_JSON = z.unknown()

async function bodyOf(request: Request, allowed: readonly string[]): Promise<Record<string, unknown>> {
  const body = (await parseJsonBodySafely<unknown>(request, ANY_JSON, MAX_BODY_BYTES)) ?? {}
  if (typeof body !== "object" || body === null || Array.isArray(body) || Object.keys(body).some((key) => !allowed.includes(key))) {
    throw new ValidationError(`The body must be a JSON object with only: ${allowed.join(", ")}.`)
  }
  return body as Record<string, unknown>
}

function idempotencyKeyOf(request: Request): string {
  const key = request.headers.get("idempotency-key")?.trim()
  if (!key) throw new ValidationError("The Idempotency-Key header is required.")
  return key
}

function instantOf(value: unknown): Date | undefined {
  if (value === undefined) return undefined
  const parsed = typeof value === "string" ? Date.parse(value) : Number.NaN
  if (!Number.isFinite(parsed)) throw new ValidationError("expiresAt must be an ISO 8601 date-time.")
  return new Date(parsed)
}

function pageOf(request: Request): { limit?: number; cursor?: string } {
  const { limit, cursor, ...rest } = parseUniqueQueryParameters(request)
  if (Object.keys(rest).length > 0) throw new ValidationError("Only limit and cursor are accepted.")
  return { ...(limit === undefined ? {} : { limit: Number(limit) }), ...(cursor === undefined ? {} : { cursor }) }
}

/** The one place a secret leaves the server: the answer to the create or rotate that made it. */
const issuedBody = (issued: IssuedApiKey): { key: ApiKeyMetadata; secret: string | null; secretAlreadyShown: boolean } =>
  ({ key: issued.key, secret: issued.secret === null ? null : issued.secret.reveal(), secretAlreadyShown: issued.secretAlreadyShown })

/** Ready-made handlers for service accounts and keys. Route them yourself; every answer is `Cache-Control: no-store`. */
export function createMachineIdentityHandlers(options: MachineIdentityHandlerOptions): MachineIdentityHandlers {
  const { machineIdentity } = options
  if (typeof options.resolveContext !== "function" || typeof options.assertValidCsrf !== "function") throw new ConfigurationError("Machine identity handlers require resolveContext and assertValidCsrf.")
  const failure = createFrameworkErrorHandler(options)
  const answer = async (work: () => Promise<{ status?: number; body: unknown }>): Promise<Response> => {
    let response: Response
    try {
      const { status, body } = await work()
      response = frameworkJson(body, { status: status ?? 200 })
    } catch (error) {
      response = failure(error)
    }
    response.headers.set("cache-control", "no-store")
    return response
  }
  // Authentication comes first, so an unauthenticated caller learns nothing from how its body or headers are judged.
  const read = (request: Request, work: (context: RequestContext) => Promise<unknown>) => answer(async () => ({ body: await work(await options.resolveContext(request)) }))
  const write = (request: Request, work: (context: RequestContext) => Promise<unknown>, status?: number) => answer(async () => {
    const context = await options.resolveContext(request)
    await options.assertValidCsrf(request)
    return { ...(status === undefined ? {} : { status }), body: await work(context) }
  })
  const issue = (request: Request, work: (context: RequestContext) => Promise<IssuedApiKey>) => write(request, async (context) => issuedBody(await work(context)), 201)

  return observeHttpHandlers(options, "machineIdentity", Object.freeze({
    createAccount: (request: Request) => write(request, async (context) => {
      const body = await bodyOf(request, ["name", "owner", "attributes"])
      const idempotencyKey = request.headers.get("idempotency-key")?.trim()
      return machineIdentity.createAccount(context, {
        name: body.name as string, owner: body.owner as string,
        ...(body.attributes === undefined ? {} : { attributes: body.attributes as Record<string, unknown> }),
        ...(idempotencyKey ? { idempotencyKey } : {}),
      })
    }, 201),
    listAccounts: (request: Request) => read(request, (context) => machineIdentity.listAccounts(context, pageOf(request))),
    setAccountStatus: (request: Request, params: { readonly accountId: string }) => write(request, async (context) => {
      const body = await bodyOf(request, ["status"])
      return machineIdentity.setAccountStatus(context, { accountId: params.accountId, status: body.status as "active" | "disabled" })
    }),
    createKey: (request: Request, params: { readonly accountId: string }) => issue(request, async (context) => {
      const body = await bodyOf(request, ["scopes", "expiresAt"])
      const expiresAt = instantOf(body.expiresAt)
      return machineIdentity.createKey(context, { accountId: params.accountId, scopes: body.scopes as string[], idempotencyKey: idempotencyKeyOf(request), ...(expiresAt ? { expiresAt } : {}) })
    }),
    listKeys: (request: Request, params: { readonly accountId: string }) => read(request, (context) => machineIdentity.listKeys(context, { accountId: params.accountId, ...pageOf(request) })),
    rotateKey: (request: Request, params: { readonly keyId: string }) => issue(request, async (context) => {
      const body = await bodyOf(request, ["overlapMs", "expiresAt"])
      const expiresAt = instantOf(body.expiresAt)
      return machineIdentity.rotateKey(context, { keyId: params.keyId, idempotencyKey: idempotencyKeyOf(request), ...(body.overlapMs === undefined ? {} : { overlapMs: body.overlapMs as number }), ...(expiresAt ? { expiresAt } : {}) })
    }),
    revokeKey: (request: Request, params: { readonly keyId: string }) => write(request, async (context) => {
      const body = await bodyOf(request, ["includeSuccessors"])
      return { items: await machineIdentity.revokeKey(context, { keyId: params.keyId, includeSuccessors: body.includeSuccessors === true }) }
    }),
  }))
}
