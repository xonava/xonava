import { constants, type BigIntStats } from "node:fs"
import { lstat, open } from "node:fs/promises"
import { ConfigurationError, UnavailableError } from "@xonava/core/domain"

export interface FileRules {
  /** How errors call the file. The path is not repeated. */
  readonly what: string
  readonly maxBytes: number
}

/** What changes when a file is replaced or edited. */
export const stampOf = (stats: BigIntStats): string => `${stats.dev}:${stats.ino}:${stats.size}:${stats.mtimeNs}:${stats.ctimeNs}`

const missing = (rules: FileRules): UnavailableError => new UnavailableError(`The ${rules.what} does not exist or cannot be read. Fix: check the path and that this user may read it.`)
export const isMissing = (error: unknown): boolean => (error as NodeJS.ErrnoException | null)?.code === "ENOENT"

/** Refuses anything but a private regular file of a sensible size. POSIX modes are not checked on Windows. */
function assertPrivate(stats: BigIntStats, rules: FileRules): void {
  if (stats.isSymbolicLink()) throw new ConfigurationError(`The ${rules.what} is a symbolic link, which is refused because its target can be changed by whoever owns the link. Fix: pass the path of the file itself.`)
  if (!stats.isFile()) throw new ConfigurationError(`The ${rules.what} is not a regular file. Fix: pass the path of a file.`)
  if (process.platform !== "win32" && (stats.mode & 0o077n) !== 0n) throw new ConfigurationError(`The ${rules.what} can be read or written by group or others, so it is refused. Fix: run chmod 600 on it, and rotate what it holds if others may have read it.`)
  if (stats.size > BigInt(rules.maxBytes)) throw new ConfigurationError(`The ${rules.what} is larger than ${rules.maxBytes} bytes, so it was not read. Fix: check that the path is the right file.`)
}

/** The current state of the path, after the checks. `undefined` when there is no file. */
export async function inspectPrivateFile(path: string, rules: FileRules): Promise<BigIntStats | undefined> {
  let stats: BigIntStats
  try { stats = await lstat(path, { bigint: true }) } catch (error) {
    if (isMissing(error)) return undefined
    throw missing(rules)
  }
  assertPrivate(stats, rules)
  return stats
}

/**
 * Reads a private file. The checks are made again on the open descriptor, so a path swapped after the first look is
 * still refused, and the stamp is that of the bytes returned. `undefined` when there is no file.
 */
export async function readPrivateFile(path: string, rules: FileRules): Promise<{ readonly text: string; readonly stamp: string } | undefined> {
  if (await inspectPrivateFile(path, rules) === undefined) return undefined
  // Windows has neither flag; the constants are then absent. O_NONBLOCK keeps a pipe from hanging the open.
  const flags = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0)
  let handle: Awaited<ReturnType<typeof open>>
  try { handle = await open(path, flags) } catch { throw missing(rules) }
  try {
    const stats = await handle.stat({ bigint: true })
    assertPrivate(stats, rules)
    const buffer = Buffer.alloc(rules.maxBytes + 1)
    let length = 0
    for (;;) {
      const { bytesRead } = await handle.read(buffer, length, buffer.length - length, length)
      if (bytesRead === 0) break
      length += bytesRead
      if (length > rules.maxBytes) throw new ConfigurationError(`The ${rules.what} is larger than ${rules.maxBytes} bytes, so it was not read. Fix: check that the path is the right file.`)
    }
    const text = buffer.toString("utf8", 0, length)
    buffer.fill(0)
    return { text, stamp: stampOf(stats) }
  } catch (error) {
    if (error instanceof ConfigurationError) throw error
    throw missing(rules)
  } finally {
    await handle.close()
  }
}

export const requireFile = <T>(found: T | undefined, rules: FileRules): T => {
  if (found === undefined) throw missing(rules)
  return found
}
