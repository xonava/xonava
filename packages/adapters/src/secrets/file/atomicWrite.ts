import { open, link, readdir, readFile, rename, unlink, writeFile } from "node:fs/promises"
import { hostname } from "node:os"
import { basename, dirname, join } from "node:path"
import { ConfigurationError, ConflictError, UnavailableError, resolveNumberSetting } from "@xonava/core/domain"
import { abortSignalError } from "@xonava/core/resilience"
import { isMissing } from "./guardedFile"

const DEFAULT_LOCK_TIMEOUT_MS = 10_000

/** The points of a write at which a crash test stops the process. */
export type WriteStep = "locked" | "temp-created" | "temp-partial" | "temp-written" | "temp-synced" | "renamed" | "directory-synced"

export interface WriteOptions {
  /** How long to wait for another writer. Default 10000. */
  readonly lockTimeoutMs?: number
  readonly signal?: AbortSignal | undefined
  /** For crash tests. Not part of the public options. */
  readonly onStep?: ((step: WriteStep) => void) | undefined
}

interface Holder { readonly pid: number; readonly host: string; readonly id: string }

const unwritable = (): UnavailableError => new UnavailableError("The file could not be written. Fix: check that the directory exists, is writable by this user and has free space.")
const exists = (error: unknown): boolean => (error as NodeJS.ErrnoException | null)?.code === "EEXIST"
const randomId = (): string => Buffer.from(crypto.getRandomValues(new Uint8Array(12))).toString("hex")

async function holderOf(path: string): Promise<Holder | undefined | "gone"> {
  try {
    const value = JSON.parse(await readFile(path, "utf8")) as Partial<Holder>
    return typeof value.pid === "number" && Number.isSafeInteger(value.pid) && value.pid > 0 && typeof value.host === "string" && typeof value.id === "string" ? value as Holder : undefined
  } catch (error) {
    return isMissing(error) ? "gone" : undefined
  }
}

/** Only a process of this host that no longer exists is known to be gone. */
function isDead(holder: Holder): boolean {
  if (holder.host !== hostname()) return false
  try { process.kill(holder.pid, 0); return false } catch (error) { return (error as NodeJS.ErrnoException).code === "ESRCH" }
}

/** Creates the lock file with its content already in it: a hard link is atomic and fails when the name is taken. */
async function claim(path: string, holder: Holder): Promise<boolean> {
  const draft = `${path}.${holder.id}`
  try {
    await writeFile(draft, JSON.stringify(holder), { flag: "wx", mode: 0o600 })
    try { await link(draft, path); return true } catch (error) {
      if (exists(error)) return false
      throw error
    } finally { await unlink(draft) }
  } catch {
    throw unwritable()
  }
}

/**
 * Removes the lock of a dead process. Only the holder of the second lock removes another's lock, after reading it again,
 * so two writers cannot both take over and remove each other's.
 */
async function breakLock(path: string, stale: Holder, me: Holder): Promise<void> {
  const breaker = `${path}.break`
  if (!await claim(breaker, me)) {
    const other = await holderOf(breaker)
    if (other !== "gone" && other !== undefined && isDead(other)) throw new ConfigurationError("A writer stopped while it was removing an old lock. Fix: delete the files ending in .lock and .lock.break next to the file, then run the command again.")
    return
  }
  try {
    const current = await holderOf(path)
    if (current !== "gone" && current?.id === stale.id) await unlink(path)
  } finally {
    await unlink(breaker)
  }
}

async function acquire(path: string, me: Holder, options: WriteOptions): Promise<void> {
  const until = Date.now() + resolveNumberSetting("Secrets file lockTimeoutMs", { default: DEFAULT_LOCK_TIMEOUT_MS, min: 0, max: 600_000 }, options.lockTimeoutMs)
  for (let delay = 2; ; delay = Math.min(delay * 2, 100)) {
    if (options.signal?.aborted) throw abortSignalError(options.signal)
    if (await claim(path, me)) return
    const holder = await holderOf(path)
    if (holder === "gone") continue
    if (holder !== undefined && isDead(holder)) await breakLock(path, holder, me)
    if (Date.now() >= until) throw new ConflictError("Another writer holds the lock. Fix: run the command again; if no writer is running, delete the file ending in .lock next to the file.")
    await new Promise((resolve) => setTimeout(resolve, delay))
  }
}

export interface LockedFile {
  /** Replaces the file: the new content is complete and on disk before it takes the name, so a reader sees old or new. */
  replace(content: string): Promise<void>
}

/** Runs `work` as the only writer of `path`. */
export async function withFileLock<T>(path: string, options: WriteOptions, work: (file: LockedFile) => Promise<T>): Promise<T> {
  const lock = `${path}.lock`
  const me: Holder = { pid: process.pid, host: hostname(), id: randomId() }
  await acquire(lock, me, options)
  const step = (name: WriteStep): void => options.onStep?.(name)
  const prefix = `${basename(path)}.tmp-`
  try {
    step("locked")
    // Left by a writer that crashed. Only the lock holder makes them, so none is in use.
    for (const name of await readdir(dirname(path)).catch(() => [])) if (name.startsWith(prefix)) await unlink(join(dirname(path), name)).catch(() => undefined)
    return await work({
      async replace(content) {
        const temp = join(dirname(path), `${prefix}${randomId()}`)
        const bytes = Buffer.from(content)
        try {
          const handle = await open(temp, "wx", 0o600)
          try {
            step("temp-created")
            // The umask may have taken bits away; the owner must be able to read and write the file.
            await handle.chmod(0o600)
            const half = bytes.length >> 1
            await handle.writeFile(bytes.subarray(0, half))
            step("temp-partial")
            await handle.writeFile(bytes.subarray(half))
            step("temp-written")
            await handle.sync()
            step("temp-synced")
          } finally {
            await handle.close()
          }
          const holder = await holderOf(lock)
          if (holder === "gone" || holder?.id !== me.id) throw new ConflictError("The lock was removed while writing, so nothing was changed. Fix: run the command again.")
          await rename(temp, path)
          step("renamed")
          await syncDirectory(dirname(path))
          step("directory-synced")
        } catch (error) {
          await unlink(temp).catch(() => undefined)
          if (error instanceof ConflictError) throw error
          throw unwritable()
        }
      },
    })
  } finally {
    const holder = await holderOf(lock)
    if (holder !== "gone" && holder?.id === me.id) await unlink(lock).catch(() => undefined)
  }
}

/** Makes the rename itself durable. Windows cannot open a directory. */
async function syncDirectory(path: string): Promise<void> {
  if (process.platform === "win32") return
  const handle = await open(path, "r")
  try { await handle.sync() } finally { await handle.close() }
}
