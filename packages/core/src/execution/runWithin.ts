/** What a piece of work is, for an observer that attributes what happens inside it (the query monitor). */
export interface ExecutionScopeLabel {
  readonly kind: "http" | "operation" | "job"
  /** The route pattern, the operation key or the job type. Never a value of the request. */
  readonly key: string
}

/**
 * Runs `run` inside the scope and returns exactly what it returned. The framework calls it around an HTTP handler, an operation and a
 * job handler when it is configured, and does nothing when it is not.
 */
export type RunWithin = <T>(scope: ExecutionScopeLabel, run: () => T) => T
