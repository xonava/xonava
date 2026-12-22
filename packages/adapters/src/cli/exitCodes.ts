import { UsageError } from "./args"

/** Process exit codes of the CLI. Stable: scripts branch on them. */
export const EXIT = Object.freeze({
  ok: 0,
  failure: 1,
  usage: 2,
  denied: 3,
  notFound: 4,
  notApplied: 5,
  configuration: 6,
  timeout: 7,
  committedButFailed: 8,
  /** A check ran to the end and found what it looks for: full scans (`explain`), breaking API changes (`openapi diff`). Not a crash: a CI job gates on it. */
  findings: 9,
  interrupted: 130,
} as const)

export type ExitCode = (typeof EXIT)[keyof typeof EXIT]

const BY_ERROR_CODE: Readonly<Record<string, ExitCode>> = {
  VALIDATION_ERROR: EXIT.usage, BAD_REQUEST: EXIT.usage,
  UNAUTHORIZED: EXIT.denied, FORBIDDEN: EXIT.denied, CAPABILITY_REQUIRED: EXIT.denied,
  NOT_FOUND: EXIT.notFound,
  CONFLICT: EXIT.notApplied, STALE_CLAIM: EXIT.notApplied, OPTIMISTIC_CONCURRENCY_FAILED: EXIT.notApplied,
  CONFIGURATION_ERROR: EXIT.configuration, RUNTIME_CAPABILITY_REQUIRED: EXIT.configuration, INVALID_POLICY_CONFIGURATION: EXIT.configuration,
  AUDIT_SINK_MISSING: EXIT.configuration, AUDIT_ACTOR_MISSING: EXIT.configuration, OUTBOX_SINK_MISSING: EXIT.configuration,
  TIMEOUT: EXIT.timeout, CANCELLED: EXIT.interrupted,
}

export interface Classified { readonly exitCode: ExitCode; readonly code: string; readonly message: string }

/**
 * Maps a failure to an exit code and a stable code. A committed-but-failed run (state changed, then something failed) is its own
 * exit code so a script never retries a change that already happened. Matches by `committed`/`code`, never by class identity, so a
 * second copy of core in `node_modules` classifies the same way.
 */
export function classifyFailure(error: unknown, interrupted: boolean): Classified {
  if (error instanceof UsageError) return { exitCode: EXIT.usage, code: "USAGE", message: error.message }
  const fields = typeof error === "object" && error !== null ? error as { committed?: unknown; code?: unknown; name?: unknown; message?: unknown } : {}
  const message = error instanceof Error ? error.message : String(error)
  if (fields.committed === true) return { exitCode: EXIT.committedButFailed, code: "COMMITTED_BUT_FAILED", message }
  if (interrupted || fields.name === "AbortError") return { exitCode: EXIT.interrupted, code: "CANCELLED", message }
  const code = typeof fields.code === "string" ? fields.code : undefined
  if (code !== undefined && Object.hasOwn(BY_ERROR_CODE, code)) return { exitCode: BY_ERROR_CODE[code]!, code, message }
  return { exitCode: EXIT.failure, code: code ?? "FAILURE", message }
}
