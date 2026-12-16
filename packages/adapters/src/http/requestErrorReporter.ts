import { createFrameworkErrorHandler, type FrameworkErrorHandlerOptions, type FrameworkResponseMetadata } from "./handleFrameworkCoreError"

/**
 * Internal: not re-exported from `http/index.ts`. The reporter of the adapter that received a request, so handlers that
 * answer their own errors report through the application's `reportError` instead of a handler-level default.
 */
const requestReporters = new WeakMap<Request, NonNullable<FrameworkErrorHandlerOptions["reportError"]>>()

/**
 * Set once per request, by `invokeHttpHandler`. A second registration for the same request is ignored: the first
 * adapter to receive a request owns it, and nothing downstream can swap the application's reporter.
 */
export function setRequestErrorReporter(request: Request, reportError: FrameworkErrorHandlerOptions["reportError"]): void {
  if (reportError && !requestReporters.has(request)) requestReporters.set(request, reportError)
}

/** Maps an error to the framework's error response, reporting through the reporter registered for `request`. */
export function frameworkErrorResponse(error: unknown, request: Request, metadata?: FrameworkResponseMetadata): Response {
  const reportError = requestReporters.get(request)
  return createFrameworkErrorHandler(reportError ? { reportError } : {})(error, metadata)
}
