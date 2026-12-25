import { assertSettings, type SettingRules } from "../domain/settings"

export interface ExecutionBudget {
  /** How deep nested operations and savepoints may go. */
  readonly maxNestingDepth: number
  /** Time limit of one operation with everything nested in it, when the caller brings no deadline. */
  readonly maxDurationMs: number
}
export const DEFAULT_EXECUTION_BUDGET: ExecutionBudget = Object.freeze({ maxNestingDepth: 8, maxDurationMs: 30_000 })
export const EXECUTION_BUDGET_RULES: SettingRules<ExecutionBudget> = Object.freeze({
  maxNestingDepth: { default: DEFAULT_EXECUTION_BUDGET.maxNestingDepth, min: 1, max: 64 },
  maxDurationMs: { default: DEFAULT_EXECUTION_BUDGET.maxDurationMs, min: 1, max: 86_400_000 },
})
/** Checks the budget and fills in what it leaves out. */
export function validateExecutionBudget(value: Partial<ExecutionBudget>): ExecutionBudget {
  assertSettings("executionBudget", EXECUTION_BUDGET_RULES, value)
  return Object.freeze({ maxNestingDepth: value.maxNestingDepth ?? DEFAULT_EXECUTION_BUDGET.maxNestingDepth, maxDurationMs: value.maxDurationMs ?? DEFAULT_EXECUTION_BUDGET.maxDurationMs })
}
