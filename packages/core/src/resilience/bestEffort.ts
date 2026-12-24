import { TimeoutError } from "../domain/errors"

/** How long the framework waits for best-effort work: work whose failure changes nothing, such as a best-effort audit write. */
export const BEST_EFFORT_WAIT_MS = 5_000

/**
 * Waits for best-effort work, but not forever: rejects with `TimeoutError` after `limitMs`, so a backend that never answers
 * cannot hold back work that is already done. The work is not stopped. Its late result or failure is dropped.
 */
export async function waitForBestEffort<T>(work: Promise<T>, limitMs: number = BEST_EFFORT_WAIT_MS): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined
  const limit = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => { reject(new TimeoutError("Best-effort work did not finish in time, so it is no longer waited for")) }, limitMs)
  })
  try {
    return await Promise.race([work, limit])
  } finally {
    clearTimeout(timer)
  }
}
