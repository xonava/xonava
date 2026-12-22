import { lstat, mkdir, writeFile } from "node:fs/promises"
import { dirname, isAbsolute, join, resolve } from "node:path"
import { UsageError } from "../args"

/** A file the command writes: a path relative to the target directory, with forward slashes, and its full text. */
export interface PlannedFile {
  readonly path: string
  readonly content: string
}

export interface TargetCheck {
  /** Paths that already exist. Nothing is written when there is any. */
  readonly conflicts: readonly string[]
  /** Paths that would leave the target or pass through a symbolic link: refused, and the operator must change the request. */
  readonly problems: readonly string[]
}

const isMissing = (error: unknown): boolean => (error as NodeJS.ErrnoException | undefined)?.code === "ENOENT"

/** A relative path that stays inside its directory: no absolute start, no `..`, no `.`, no empty or backslash segments. */
export function safeRelativePath(path: string): string | undefined {
  if (path === "" || isAbsolute(path) || path.includes("\\") || /^[A-Za-z]:/.test(path)) return undefined
  const segments = path.split("/")
  if (segments.some((segment) => segment === "" || segment === "." || segment === "..")) return undefined
  return path
}

/**
 * Checks every planned path before anything is written: each must stay inside `root`, no directory on its way may be a symbolic link
 * or a file, and none may already exist (a symbolic link counts as existing). The check is the whole plan's, so one conflict refuses all.
 */
export async function checkTargets(root: string, files: readonly PlannedFile[]): Promise<TargetCheck> {
  const conflicts: string[] = []
  const problems: string[] = []
  const rootStat = await lstat(root).catch((error: unknown) => (isMissing(error) ? undefined : Promise.reject(error)))
  if (rootStat !== undefined && rootStat.isSymbolicLink()) return { conflicts, problems: [`${root} is a symbolic link. Fix: point the command at the real directory.`] }
  if (rootStat !== undefined && !rootStat.isDirectory()) return { conflicts, problems: [`${root} is not a directory. Fix: pass a directory.`] }
  for (const file of files) {
    const path = safeRelativePath(file.path)
    if (path === undefined) {
      problems.push(`${file.path} would leave the target directory. Fix: this is a bug in the generator; report it.`)
      continue
    }
    const segments = path.split("/")
    let current = root
    for (const [index, segment] of segments.entries()) {
      current = join(current, segment)
      const stat = await lstat(current).catch((error: unknown) => {
        if (isMissing(error)) return undefined
        // A component of the path is a file: the path cannot exist under it.
        if ((error as NodeJS.ErrnoException | undefined)?.code === "ENOTDIR") return "notDirectory" as const
        return Promise.reject(error)
      })
      if (stat === "notDirectory") {
        problems.push(`${segments.slice(0, index).join("/") || "."} is a file where a directory is needed. Fix: move it out of the way.`)
        break
      }
      if (stat === undefined) break
      const last = index === segments.length - 1
      if (stat.isSymbolicLink()) {
        problems.push(`${path} passes through the symbolic link ${segments.slice(0, index + 1).join("/")}. Fix: remove the link or choose another directory; nothing was written.`)
        break
      }
      if (last) conflicts.push(path)
      else if (!stat.isDirectory()) {
        problems.push(`${segments.slice(0, index + 1).join("/")} is a file where a directory is needed. Fix: move it out of the way.`)
        break
      }
    }
  }
  return { conflicts, problems }
}

/**
 * Writes the planned files, each with an exclusive create, so a file that appeared after the check is refused rather than replaced.
 * Callers run checkTargets first; this never overwrites.
 */
export async function writePlannedFiles(root: string, files: readonly PlannedFile[]): Promise<string[]> {
  const written: string[] = []
  await mkdir(root, { recursive: true })
  for (const file of files) {
    const path = safeRelativePath(file.path)
    if (path === undefined) throw new UsageError(`${file.path} would leave the target directory, so nothing more was written. Fix: report this as a bug in the generator.`)
    const full = resolve(root, path)
    await mkdir(dirname(full), { recursive: true })
    await writeFile(full, file.content, { flag: "wx" })
    written.push(path)
  }
  return written
}
