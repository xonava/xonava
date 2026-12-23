import type { OperationEnvironment } from "@xonava/core/operation"

/**
 * Lets a built-in handler factory run something other than `runOperation` behind the write handler's admission, CSRF, rate
 * limit and idempotency steps: a service method that composes operations. Not exported from the package.
 */
export const writeRunners = new WeakMap<object, (context: OperationEnvironment, input: unknown) => Promise<unknown>>()
