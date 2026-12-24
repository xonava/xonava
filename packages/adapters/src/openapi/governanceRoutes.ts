import { contractSchema as s } from "./contractSchema"
import { defineRouteContract } from "./routeContract"

const id = s.string({ minLength: 1, maxLength: 1000 })
const text = s.string({ minLength: 1, maxLength: 1000 })
const kind = s.enum(["tenant", "entity", "resource", "subject"])
const target = s.object({ kind, entity: text.optional(), id: id.optional(), subjectType: text.optional(), subjectId: id.optional() })
const hold = s.object({ id, tenantId: s.string(), target, reason: text, placedBy: s.string(), placedAt: s.datetime(), releasedAt: s.datetime().optional(), releasedBy: s.string().optional(), releaseReason: text.optional() })
const request = s.object({
  id, kind: s.enum(["export", "erasure"]), subjectType: text, subjectId: id, state: s.enum(["requested", "running", "completed", "blocked", "failed"]),
  reason: text, requestedBy: s.string(), createdAt: s.datetime(), updatedAt: s.datetime(), expiresAt: s.datetime().nullable(),
  /** Export only, once written. */
  files: s.object({ manifestKey: s.string().optional(), parts: s.array(s.object({ key: s.string(), rows: s.integer(), sha256: s.string() })) }).optional(),
  /** Erasure only: what was done, without row values. */
  report: s.object({ entities: s.json(), framework: s.json(), keyDestroyed: s.boolean(), frameworkScrubbed: s.boolean(), exportObjectsDeleted: s.integer(), detail: s.string().optional() }).optional(),
})
const subject = { subjectType: text, subjectId: id, reason: text }

/** The route contracts of `createGovernanceHandlers`, for `generateOpenApiDocument` (`operations`) and `createOperationClient`. */
export function createGovernanceRouteContracts(options: { readonly basePath?: string } = {}) {
  const base = options.basePath ?? "/governance"
  const common = (name: string, summary: string) => ({ operationId: `governance.${name}`, routeKey: `governance.${name}`, summary, tags: ["governance"] })
  const refusals = { 404: ["NOT_FOUND"], 409: ["CONFLICT"] } as const
  return Object.freeze({
    listHolds: defineRouteContract({ ...common("listHolds", "List active legal holds"), method: "GET", path: `${base}/holds`, output: s.object({ items: s.array(hold) }) }),
    placeHold: defineRouteContract({ ...common("placeHold", "Place a legal hold"), method: "POST", idempotency: "forbidden", path: `${base}/holds`, body: s.object({ target, reason: text }), output: hold, successStatus: 201, errors: { 409: ["CONFLICT"] } }),
    releaseHold: defineRouteContract({ ...common("releaseHold", "Release a legal hold"), method: "POST", idempotency: "forbidden", path: `${base}/holds/{id}/release`, params: { id }, body: s.object({ reason: text }), output: hold, errors: refusals }),
    requestExport: defineRouteContract({ ...common("requestExport", "Request a subject export"), method: "POST", idempotency: "forbidden", path: `${base}/exports`, body: s.object({ ...subject, full: s.boolean().optional() }), output: request, successStatus: 202 }),
    requestErasure: defineRouteContract({ ...common("requestErasure", "Request a subject erasure"), method: "POST", idempotency: "forbidden", path: `${base}/erasures`, body: s.object(subject), output: request, successStatus: 202 }),
    getRequest: defineRouteContract({ ...common("getRequest", "Read an export or erasure request"), method: "GET", path: `${base}/requests/{id}`, params: { id }, output: request, errors: { 404: ["NOT_FOUND"] } }),
  })
}
