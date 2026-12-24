import { contractSchema as s } from "./contractSchema"
import { defineRouteContract } from "./routeContract"

const id = s.string({ minLength: 1, maxLength: 100 })
const instant = s.datetime()
const account = {
  id, name: s.string(), status: s.enum(["active", "disabled"]), owner: s.string(), attributes: s.json(),
  createdBy: s.string(), createdAt: instant, updatedAt: instant,
}
const key = s.object({
  keyId: id, accountId: id, lastFour: s.string(), scopes: s.array(s.string()), createdBy: s.string(), createdAt: instant,
  expiresAt: instant.nullable(), revokedAt: instant.nullable(), revokedBy: s.string().nullable(), lastUsedAt: instant.nullable(), successorKeyId: s.string().nullable(),
})
/** `secret` is present only in the first answer of a create or rotate. */
const issued = s.object({ key, secret: s.string().nullable(), secretAlreadyShown: s.boolean() })
const page = { limit: s.integer({ minimum: 1 }).optional(), cursor: s.string({ maxLength: 255 }).optional() }

/**
 * The route contracts of `createMachineIdentityHandlers`, for `generateOpenApiDocument` (`operations`) and
 * `createOperationClient`. Mount the handlers at these paths.
 */
export function createMachineIdentityRouteContracts(options: { readonly basePath?: string } = {}) {
  const base = options.basePath ?? "/machine-identity"
  const common = (name: string, summary: string) => ({ operationId: `machineIdentity.${name}`, summary, tags: ["machineIdentity"] })
  const errors = { 404: ["NOT_FOUND"], 409: ["CONFLICT"] } as const
  return Object.freeze({
    createAccount: defineRouteContract({ ...common("createAccount", "Create a service account"), method: "POST", path: `${base}/accounts`, body: s.object({ name: s.string(), owner: s.string(), attributes: s.json().optional() }), output: s.object(account), successStatus: 201, idempotency: "required", errors }),
    listAccounts: defineRouteContract({ ...common("listAccounts", "List service accounts"), method: "GET", path: `${base}/accounts`, query: page, output: s.object({ items: s.array(s.object(account)), nextCursor: s.string().nullable() }) }),
    setAccountStatus: defineRouteContract({ ...common("setAccountStatus", "Enable or disable a service account"), method: "POST", path: `${base}/accounts/{accountId}/status`, params: { accountId: id }, body: s.object({ status: s.enum(["active", "disabled"]) }), output: s.object(account), idempotency: "derived", errors }),
    createKey: defineRouteContract({ ...common("createKey", "Create an API key; the secret is shown only here"), method: "POST", path: `${base}/accounts/{accountId}/keys`, params: { accountId: id }, body: s.object({ scopes: s.array(s.string()), expiresAt: instant.optional() }), output: issued, successStatus: 201, idempotency: "required", errors }),
    listKeys: defineRouteContract({ ...common("listKeys", "List the keys of a service account"), method: "GET", path: `${base}/accounts/{accountId}/keys`, params: { accountId: id }, query: page, output: s.object({ items: s.array(key), nextCursor: s.string().nullable() }), errors: { 404: ["NOT_FOUND"] } }),
    rotateKey: defineRouteContract({ ...common("rotateKey", "Replace an API key; the old one works for the overlap"), method: "POST", path: `${base}/keys/{keyId}/rotate`, params: { keyId: id }, body: s.object({ overlapMs: s.integer({ minimum: 0 }).optional(), expiresAt: instant.optional() }), output: issued, successStatus: 201, idempotency: "required", errors }),
    revokeKey: defineRouteContract({ ...common("revokeKey", "Revoke an API key"), method: "POST", path: `${base}/keys/{keyId}/revoke`, params: { keyId: id }, body: s.object({ includeSuccessors: s.boolean().optional() }), output: s.object({ items: s.array(key) }), idempotency: "derived", errors }),
  })
}
