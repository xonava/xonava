import { createExecutionDeadline, type IoContext } from "@xonava/core/operation"

/**
 * The signal and deadline of a request as the `io` every I/O port call on its behalf carries. A request deadline that is not
 * a valid instant is ignored here: the operation pipeline already rejects such a request, and a port call must not fail
 * differently for the same input.
 */
export function requestIo(context: { readonly signal: AbortSignal; readonly deadline?: string }): IoContext {
  const at = context.deadline === undefined ? Number.NaN : Date.parse(context.deadline)
  return Object.freeze({
    signal: context.signal,
    ...(Number.isFinite(at) ? { deadline: createExecutionDeadline(new Date(at)) } : {}),
  })
}

export const systemIoClock = Object.freeze({ now: (): Date => new Date() })
