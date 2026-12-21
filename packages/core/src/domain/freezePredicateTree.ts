import type { PredicateNode } from "./predicate"

/** Freezes a predicate tree in place (nodes already frozen are skipped with their subtree), so a shared scope cannot be altered. */
export function freezePredicateTree<T extends PredicateNode>(root: T): T {
  const stack: PredicateNode[] = [root]
  while (stack.length > 0) {
    const node = stack.pop()!
    if (Object.isFrozen(node)) continue
    Object.freeze(node)
    if (node.kind === "not") stack.push(node.filter)
    else if (node.kind === "and" || node.kind === "or") {
      Object.freeze(node.filters)
      stack.push(...node.filters)
    }
  }
  return root
}
