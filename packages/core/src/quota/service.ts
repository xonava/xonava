import {
  CancelledError, ConfigurationError, ConflictError, ForbiddenError, FrameworkCoreError, RateLimitError, RuntimeCapabilityError, UnavailableError, ValidationError,
} from "../domain/errors"
import { assertIoActive, ioArgs, type IoContext } from "../operation/deadline"
import { waitForBestEffort } from "../resilience/bestEffort"
import {
  validateQuotaDecision, validateQuotaInspection, validateQuotaRequest, type QuotaDecision, type QuotaPort, type QuotaReleaseResult, type QuotaRequest, type QuotaSubject,
} from "./quota"
import { isStorableQuotaKey, MAX_QUOTA_KEY_LENGTH, quotaWindowEnd } from "./storage"

/** What happens when the quota store cannot answer: `fail-closed` refuses the work, `fail-open` lets it through uncounted. */
export type QuotaFailureMode = "fail-closed" | "fail-open"

export interface QuotaDefinition {
  /** Units allowed in one window: 1 to 2^53 - 1. */
  readonly limit: number
  /** Length of the window in milliseconds. Windows are fixed: a day-long window starts at 00:00 UTC. */
  readonly windowMs: number
  /** Overrides the failure mode of `createQuota` for this quota. */
  readonly failureMode?: QuotaFailureMode
}

export interface CreateQuotaOptions<TName extends string> {
  readonly port: QuotaPort
  readonly quotas: Readonly<Record<TName, QuotaDefinition>>
  /** Default `fail-closed`. */
  readonly failureMode?: QuotaFailureMode
  /** This process's clock in epoch milliseconds, used only for `Retry-After` and for uncounted answers. The windows follow the store's clock. */
  readonly now?: () => number
}

export interface QuotaCallOptions {
  /** Replaces the declared limit for this call, for example with the limit of the caller's plan. */
  readonly limit?: number
  /** The caller's signal and deadline. A cancelled or expired call fails before the store is touched, whatever the failure mode. */
  readonly io?: IoContext
}

export interface QuotaConsumeOptions extends QuotaCallOptions {
  /** Units to use; default 1. */
  readonly amount?: number
  /** The same key counts once for one quota and one subject. */
  readonly idempotencyKey?: string
}

/** A decision, and whether the store made it. `counted: false` is a fail-open answer: the store did not answer and nothing is known to be counted. */
export interface QuotaOutcome extends QuotaDecision { readonly counted: boolean }

export interface Quota<TName extends string> {
  /** Whether a quota of this name is declared, so that a setting that names one can be checked at startup. */
  has(name: string): boolean
  /** Uses units, or throws `QuotaExceededError` when they do not fit. */
  consume(name: TName, subject: QuotaSubject, options?: QuotaConsumeOptions): Promise<QuotaOutcome>
  /** As `consume`, but answers `allowed: false` instead of throwing. */
  tryConsume(name: TName, subject: QuotaSubject, options?: QuotaConsumeOptions): Promise<QuotaOutcome>
  /** Reads what is left and changes nothing. */
  inspect(name: TName, subject: QuotaSubject, options?: QuotaCallOptions): Promise<QuotaDecision>
  /** Gives back the units an earlier `consume` used under this idempotency key, once, while its window is open. */
  release(name: TName, subject: QuotaSubject, options: { readonly idempotencyKey: string; readonly io?: IoContext }): Promise<QuotaReleaseResult>
}

/**
 * A quota has no room for the request. It is a `RateLimitError`, so every place that maps one answers the same: HTTP 429, code
 * `RATE_LIMIT_EXCEEDED`, and `Retry-After` until the window ends.
 */
export class QuotaExceededError extends RateLimitError {
  readonly quota: string
  /** When the window ends, in epoch milliseconds of the store's clock. */
  readonly resetAt: number
  readonly amount: number
  readonly limit: number
  readonly used: number

  constructor(input: { readonly quota: string; readonly amount: number; readonly limit: number; readonly used: number; readonly resetAt: number; readonly nowMs?: number }) {
    super(Math.max(Math.ceil(input.resetAt - (input.nowMs ?? Date.now())), 0))
    this.message = "Quota exceeded"
    this.quota = input.quota
    this.amount = input.amount
    this.limit = input.limit
    this.used = input.used
    this.resetAt = input.resetAt
  }
}

const OPTION_KEYS = ["port", "quotas", "failureMode", "now"]
const DEFINITION_KEYS = ["limit", "windowMs", "failureMode"]

function refuseUnknown(value: object, known: readonly string[], what: string): void {
  const unknown = Object.keys(value).filter((key) => !known.includes(key))
  if (unknown.length > 0) throw new ConfigurationError(`${what} has an unknown setting. Fix: use only ${known.join(", ")}.`, { unknown })
}

function failureModeOf(value: unknown, fallback: QuotaFailureMode): QuotaFailureMode {
  if (value === undefined) return fallback
  if (value !== "fail-closed" && value !== "fail-open") throw new ConfigurationError("Quota failureMode is not recognised. Fix: use fail-closed or fail-open.")
  return value
}

function positive(value: unknown, what: string): number {
  if (!Number.isSafeInteger(value) || (value as number) < 1) throw new ConfigurationError(`${what} must be an integer from 1 to ${Number.MAX_SAFE_INTEGER}.`)
  return value as number
}

/** Refusals of the request itself. The store answered, so a failure mode has nothing to decide. */
function isAnswer(error: unknown): boolean {
  return error instanceof ValidationError || error instanceof ConflictError || error instanceof ConfigurationError || error instanceof RuntimeCapabilityError
    || error instanceof CancelledError || error instanceof ForbiddenError
}

/**
 * Named quotas over one store. The names, limits and windows are checked here, so a wrong setting stops the application at startup.
 *
 * ```ts
 * const quota = createQuota({ port: store, quotas: { exports: { limit: 100, windowMs: 86_400_000 } } })
 * await quota.consume("exports", { scope: { kind: "tenant", tenantId: "t1" } })
 * ```
 */
export function createQuota<const TName extends string>(options: CreateQuotaOptions<TName>): Quota<TName> {
  if (options === null || typeof options !== "object") throw new ConfigurationError("Quota options must be an object with port and quotas.")
  refuseUnknown(options, OPTION_KEYS, "createQuota")
  const { port, quotas, now = Date.now } = options
  if (typeof port?.consume !== "function") throw new ConfigurationError("Quota port must have a consume method. Fix: pass a quota store.")
  if (typeof now !== "function") throw new ConfigurationError("Quota now must be a function that returns epoch milliseconds.")
  if (quotas === null || typeof quotas !== "object" || Object.keys(quotas).length === 0) throw new ConfigurationError("Quota needs at least one named quota. Fix: declare quotas: { name: { limit, windowMs } }.")
  const defaultMode = failureModeOf(options.failureMode, "fail-closed")
  const declared = new Map<string, Required<QuotaDefinition>>()
  for (const [name, definition] of Object.entries<QuotaDefinition>(quotas)) {
    if (!isStorableQuotaKey(name)) throw new ConfigurationError(`Quota name must be 1 to ${MAX_QUOTA_KEY_LENGTH} characters of well-formed text. Fix: use a short name such as exports.`)
    if (definition === null || typeof definition !== "object") throw new ConfigurationError(`Quota "${name}" must be an object with limit and windowMs.`)
    refuseUnknown(definition, DEFINITION_KEYS, `Quota "${name}"`)
    declared.set(name, Object.freeze({
      limit: positive(definition.limit, `Quota "${name}" limit`),
      windowMs: positive(definition.windowMs, `Quota "${name}" windowMs`),
      failureMode: failureModeOf(definition.failureMode, defaultMode),
    }))
  }

  const find = (name: string): Required<QuotaDefinition> => {
    const definition = declared.get(name)
    if (definition === undefined) throw new ConfigurationError("This quota is not declared, so nothing was counted. Fix: add its name to the quotas of createQuota.")
    return definition
  }
  /** Validates first and then checks the caller's deadline, so neither is ever answered by the failure mode. */
  const prepare = (name: string, subject: QuotaSubject, call: QuotaConsumeOptions): { request: QuotaRequest; failureMode: QuotaFailureMode } => {
    const { limit, windowMs, failureMode } = find(name)
    const request = validateQuotaRequest({
      quotaKey: name, subject, amount: call.amount ?? 1, limit: call.limit ?? limit, windowMs,
      ...(call.idempotencyKey === undefined ? {} : { idempotencyKey: call.idempotencyKey }),
    })
    assertIoActive(call.io, { now: () => new Date(now()) })
    return { request, failureMode }
  }
  const outage = (error: unknown): unknown => (error instanceof FrameworkCoreError ? error : new UnavailableError("Quota store could not answer, so the quota was not checked.", error))
  /** A malformed answer is a fault of the store, not of the caller. */
  const checked = <T>(check: () => T): T => {
    try { return check() } catch (error) { throw new UnavailableError("Quota store returned an invalid answer.", error) }
  }

  const tryConsume = async (name: TName, subject: QuotaSubject, call: QuotaConsumeOptions = {}): Promise<QuotaOutcome> => {
    const { request, failureMode } = prepare(name, subject, call)
    try {
      const work = (async () => port.consume(request, ...ioArgs(call.io)))()
      // Fail-open: a store that hangs is a store that fails, so it is not waited for without limit either.
      const answer = await (failureMode === "fail-open" ? waitForBestEffort(work) : work)
      return Object.freeze({ ...checked(() => validateQuotaDecision(request, answer)), counted: true })
    } catch (error) {
      if (isAnswer(error)) throw error
      // The caller gave up while the store was working: that is not an outage.
      assertIoActive(call.io, { now: () => new Date(now()) })
      if (failureMode === "fail-closed") throw outage(error)
      return Object.freeze({ allowed: true, used: 0, remaining: request.limit, resetAt: quotaWindowEnd(now(), request.windowMs), counted: false })
    }
  }

  return Object.freeze<Quota<TName>>({
    has: (name) => declared.has(name),
    tryConsume,
    async consume(name, subject, call = {}) {
      const outcome = await tryConsume(name, subject, call)
      if (outcome.allowed) return outcome
      throw new QuotaExceededError({ quota: name, amount: call.amount ?? 1, limit: call.limit ?? find(name).limit, used: outcome.used, resetAt: outcome.resetAt, nowMs: now() })
    },
    async inspect(name, subject, call = {}) {
      const { request: { quotaKey, limit, windowMs, subject: checkedSubject } } = prepare(name, subject, call)
      if (port.inspect === undefined) throw new RuntimeCapabilityError("The quota store cannot show what is left. Fix: bind a store that implements inspect.", { capability: "quotaInspect" })
      const request = { quotaKey, subject: checkedSubject, limit, windowMs }
      try {
        const answer = await port.inspect(request, ...ioArgs(call.io))
        return checked(() => validateQuotaInspection(request, answer))
      } catch (error) { throw outage(error) }
    },
    async release(name, subject, call) {
      const { request } = prepare(name, subject, call)
      if (request.idempotencyKey === undefined) throw new ValidationError("Quota release needs the idempotency key of the consumption to give back.")
      if (port.release === undefined) throw new RuntimeCapabilityError("The quota store cannot give units back. Fix: bind a store that implements release.", { capability: "quotaRelease" })
      try {
        const answer = await port.release({ quotaKey: name, subject: request.subject, idempotencyKey: request.idempotencyKey }, ...ioArgs(call.io))
        if (typeof answer?.released !== "boolean") throw new UnavailableError("Quota store returned an invalid answer.")
        return Object.freeze({ released: answer.released })
      } catch (error) { throw outage(error) }
    },
  })
}
