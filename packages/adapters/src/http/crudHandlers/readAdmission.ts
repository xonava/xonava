import { admitRequest, type AdmittedRequest } from "../requestAdmission"
import type { resolveRequestMetadata } from "../requestBody"
import { resolvePublicReadAccess } from "./publicRead"
import { capabilityModeOf, entityRateLimit } from "./shared"
import type { CrudOptions } from "./types"

export type AdmitRead = (route: "list" | "detail", args: {
  readonly request: Request
  readonly metadata: ReturnType<typeof resolveRequestMetadata>
  /** Whether the handler was built for a public route. */
  readonly publicRoute: boolean
  readonly pathParameters?: Readonly<Record<string, string>>
}) => Promise<AdmittedRequest>

/** Admission of the generated list and detail: the one order of `admitRequest`, with the entity's settings for the route. */
export function createReadAdmission(options: CrudOptions<any, any, any, any, any>): AdmitRead {
  const { key: capabilityKey } = capabilityModeOf(options)
  return (route, { request, metadata, publicRoute, pathParameters }) => admitRequest({
    deps: options.adapterDeps, normalization: options.requestNormalization, routeKey: route, moduleKey: options.moduleKey, action: "read", capabilityKey,
    request, metadata, pathParameters,
    publicRoute,
    publicRead: publicRoute ? () => resolvePublicReadAccess(options, route) : undefined,
    clearsCache: false,
    getCacheAdapter: options.getCacheAdapter,
    rateLimit: entityRateLimit(options.rateLimit?.[route]),
    rateLimitName: `${options.moduleKey}:crud:${route}`,
    gates: options.gates?.[route],
  })
}
