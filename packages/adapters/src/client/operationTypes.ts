import type { BinaryContent, InferContractSchema, TextContent } from "../openapi/contractSchema"
import type { RouteBody, RouteCodes, RouteContract, RouteContractTypes, RouteOutput, RouteParams, RouteQuery, RouteResponseHeaders } from "../openapi/routeContract"
import type { CrudCallOptions, CrudFailure, CrudSuccess, CrudWriteKey } from "./types"

/** The contracts a client is made from, by the name each is called under. */
export type OperationContracts = Readonly<Record<string, RouteContract>>

type TypesOf<TContract> = TContract extends RouteContract<infer TTypes> ? TTypes : never
type Simplify<T> = { [K in keyof T]: T[K] } & {}
type HasKeys<T> = [keyof T] extends [never] ? false : true

type IsUnion<T, U = T> = T extends unknown ? ([U] extends [T] ? false : true) : never
/** The media types of a `binary()` or `text()` request body; `never` for a JSON body or none. */
type RequestMedia<TContract> = InferContractSchema<TypesOf<TContract>["body"]> extends infer TValue
  ? [TValue] extends [never] ? never : TValue extends BinaryContent<infer TMedia, boolean> | TextContent<infer TMedia> ? TMedia : never
  : never
/** `contentType`: required when the body takes several media types, else optional. */
type ContentTypeInput<TContract> = [RequestMedia<TContract>] extends [never] ? {}
  : "*/*" extends RequestMedia<TContract> ? { readonly contentType?: string }
    : true extends IsUnion<RequestMedia<TContract>> ? { readonly contentType: RequestMedia<TContract> }
      : { readonly contentType?: RequestMedia<TContract> }

/**
 * The input a call takes, from the contract alone: `params` when the path has parameters, `query` when it declares any (optional
 * when none is required), `body` when it takes one. A contract with no input takes no input argument.
 */
export type OperationInput<TContract> = Simplify<
  (HasKeys<RouteParams<TContract>> extends true ? { readonly params: RouteParams<TContract> } : {})
  & (HasKeys<RouteQuery<TContract>> extends true ? ({} extends RouteQuery<TContract> ? { readonly query?: RouteQuery<TContract> } : { readonly query: RouteQuery<TContract> }) : {})
  & ([RouteBody<TContract>] extends [never] ? {} : { readonly body: RouteBody<TContract> })
  & ContentTypeInput<TContract>
>

/**
 * The options of a call: `signal`; `idempotencyKey` when the contract's idempotency is `required` (pass the key of an earlier
 * attempt to retry it); `version` when it is versioned (required: it is sent as `If-Match`).
 */
export type OperationCallOptions<TContract> = CrudCallOptions
  & (TypesOf<TContract>["idempotency"] extends "required" ? { readonly idempotencyKey?: string } : {})
  & (TypesOf<TContract>["versioned"] extends true ? { readonly version: number } : {})

type OptionsArgs<TContract> = TypesOf<TContract>["versioned"] extends true ? [options: OperationCallOptions<TContract>] : [options?: OperationCallOptions<TContract>]

type OptionalInputArgs<TContract> = TypesOf<TContract>["versioned"] extends true
  ? [input: OperationInput<TContract> | undefined, options: OperationCallOptions<TContract>]
  : [input?: OperationInput<TContract>, options?: OperationCallOptions<TContract>]

export type OperationArgs<TContract> = HasKeys<OperationInput<TContract>> extends true
  ? ({} extends OperationInput<TContract> ? OptionalInputArgs<TContract> : [input: OperationInput<TContract>, ...OptionsArgs<TContract>])
  : OptionsArgs<TContract>

/** The codes the framework itself answers with; whichever a route can answer with is in its document. */
export type OperationStandardCode =
  | "VALIDATION_ERROR" | "BAD_REQUEST" | "INVALID_JSON" | "REQUIRED_HEADER_MISSING" | "UNAUTHORIZED" | "CAPABILITY_REQUIRED" | "FORBIDDEN"
  | "CONFLICT" | "OPTIMISTIC_CONCURRENCY_FAILED" | "REQUEST_BODY_TOO_LARGE" | "UNSUPPORTED_MEDIA_TYPE" | "PRECONDITION_REQUIRED"
  | "RATE_LIMIT_EXCEEDED" | "INTERNAL_SERVER_ERROR" | "CANCELLED" | "SERVICE_UNAVAILABLE" | "TIMEOUT"

/**
 * An error response, narrowed to what the document lists: the codes the contract declares, the framework's own codes, or
 * `UNEXPECTED_RESPONSE` for a status or code the document does not list (its `details` hold what arrived).
 */
export type OperationFailure<TCode extends string> = Omit<CrudFailure, "error"> & {
  readonly error: { readonly code: TCode | OperationStandardCode | "UNEXPECTED_RESPONSE"; readonly message: string; readonly details: unknown }
}

/** `responseHeaders` of a success, only for a contract that declares any. */
type SuccessHeaders<TContract> = HasKeys<RouteResponseHeaders<TContract>> extends true ? { readonly responseHeaders: RouteResponseHeaders<TContract> } : unknown

export type OperationResult<TContract> = ((CrudSuccess<"ok", RouteOutput<TContract>> & SuccessHeaders<TContract>) | OperationFailure<RouteCodes<TContract>>)
  & (TypesOf<TContract>["idempotency"] extends "required" ? CrudWriteKey : unknown)

export type OperationMethod<TContract> = (...args: OperationArgs<TContract>) => Promise<OperationResult<TContract>>

/** One method per contract, typed from the contract's declaration. */
export type OperationClient<TContracts extends OperationContracts> = { readonly [K in keyof TContracts]: OperationMethod<TContracts[K]> }

export type { RouteContractTypes }
