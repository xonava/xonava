/** How long the pool waits before it replaces the thread of the `crashes`th crash in a row: not at all, then ever longer. */
export function respawnDelayMs(crashes: number, baseDelayMs: number, maxDelayMs: number): number {
  return crashes <= 1 ? 0 : Math.min(maxDelayMs, baseDelayMs * 2 ** (crashes - 2))
}
