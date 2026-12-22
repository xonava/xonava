/**
 * The seam between the interpreter and the compiler, so neither imports the other's module in a cycle: a registered action
 * scope answers with its closure when it has one that may be used at `depth`. Written only by compiledPredicate.ts.
 */
import type { PredicateNode } from "./predicate"

export const compiledScopes = new WeakMap<PredicateNode, (depth: number) => ((record: Readonly<Record<string, unknown>>) => boolean | null) | undefined>()
