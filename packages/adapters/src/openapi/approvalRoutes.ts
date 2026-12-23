import { contractSchema as s } from "./contractSchema"
import { defineRouteContract } from "./routeContract"

const id = s.string({ minLength: 1, maxLength: 100 })
const digest = s.string({ minLength: 1, maxLength: 100 })
const status = s.enum(["pending", "approved", "rejected", "withdrawn", "applied", "expired"])
const view = {
  id, operationKey: s.string(), definitionVersion: s.integer(), status, proposerId: s.string(),
  /** `version` is a number or a string. */
  target: s.object({ resourceType: s.string(), resourceId: s.string(), version: s.json() }),
  requiredApprovals: s.integer({ minimum: 1, maximum: 10 }), inputDigest: digest, createdAt: s.datetime(), expiresAt: s.datetime(),
}

/**
 * The route contracts of `createApprovalHandlers`, for `generateOpenApiDocument` (`operations`) and `createOperationClient`.
 * Route keys match the handlers' (`<moduleKey>.<method>`).
 */
export function createApprovalRouteContracts(options: { readonly basePath?: string; readonly moduleKey?: string } = {}) {
  const base = options.basePath ?? "/approvals"
  const moduleKey = options.moduleKey ?? "approvals"
  const common = (name: string, summary: string) => ({ operationId: `${moduleKey}.${name}`, routeKey: `${moduleKey}.${name}`, summary, tags: [moduleKey] })
  const notFound = { 404: ["NOT_FOUND"], 409: ["CONFLICT"] } as const
  const byId = { params: { id }, output: s.object(view), idempotency: "required", errors: notFound } as const
  const decision = s.object({ inputDigest: digest, reason: s.string({ maxLength: 1000 }).optional() })
  return Object.freeze({
    propose: defineRouteContract({ ...common("propose", "Propose a change that needs approval"), method: "POST", path: base, body: s.object({ operationKey: s.string({ minLength: 1, maxLength: 255 }), input: s.json() }), output: s.object(view), successStatus: 201, idempotency: "required", errors: { 409: ["CONFLICT"] } }),
    approve: defineRouteContract({ ...common("approve", "Approve a proposal"), ...byId, method: "POST", path: `${base}/{id}/approve`, body: decision }),
    reject: defineRouteContract({ ...common("reject", "Reject a proposal"), ...byId, method: "POST", path: `${base}/{id}/reject`, body: decision }),
    withdraw: defineRouteContract({ ...common("withdraw", "Withdraw your own proposal"), ...byId, method: "POST", path: `${base}/{id}/withdraw` }),
    apply: defineRouteContract({ ...common("apply", "Apply an approved proposal"), ...byId, method: "POST", path: `${base}/{id}/apply`, body: s.object({ inputDigest: digest }) }),
    get: defineRouteContract({
      ...common("get", "Read a proposal, its input and its decisions"), method: "GET", path: `${base}/{id}`, params: { id }, errors: { 404: ["NOT_FOUND"] },
      output: s.object({ ...view, input: s.json(), decisions: s.array(s.object({ approverId: s.string(), decision: s.enum(["approve", "reject"]), reason: s.string().optional(), decidedAt: s.datetime() })) }),
    }),
    list: defineRouteContract({
      ...common("list", "List proposals, newest first"), method: "GET", path: base,
      query: { status: status.optional(), resourceType: s.string({ maxLength: 128 }).optional(), resourceId: s.string({ maxLength: 255 }).optional(), page: s.integer({ minimum: 1 }).optional(), pageSize: s.integer({ minimum: 1, maximum: 100 }).optional() },
      output: s.object({ rows: s.array(s.object(view)), page: s.integer(), pageSize: s.integer() }),
    }),
  })
}
