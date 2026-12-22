import { lstat, readdir, readFile } from "node:fs/promises"
import { basename, join, resolve } from "node:path"
import { UsageError } from "../args"
import { EXIT, type ExitCode } from "../exitCodes"
import type { ScaffoldCommand } from "./command"
import { planEntity, type MigrationFile } from "./entity"
import { checkTargets, writePlannedFiles, type PlannedFile } from "./files"
import { PROJECT_MARKER, planProject } from "./init"
import { isStarterDatabase, validateProjectName, type StarterDatabase } from "./names"
import { readFileSync } from "node:fs"

export interface ScaffoldResult {
  readonly exitCode: ExitCode
  readonly action: string
  readonly dryRun: boolean
  readonly files: readonly string[]
  readonly conflicts: readonly string[]
  readonly problems: readonly string[]
  readonly wiring: readonly string[]
  readonly text: string
}

const isMissing = (error: unknown): boolean => (error as NodeJS.ErrnoException | undefined)?.code === "ENOENT"

/** The version of the package this command ships in, read from its own package.json beside the source tree. */
export function ownVersion(): string {
  const manifest = JSON.parse(readFileSync(new URL("../../../package.json", import.meta.url), "utf8")) as { version?: unknown }
  if (typeof manifest.version !== "string") throw new Error("The xonava package has no version, so the project cannot pin it.")
  return manifest.version
}

/** Reads the project marker of an existing project: its database. Anything else is refused, so a generated entity never lands in a guessed project. */
async function projectDatabase(root: string): Promise<StarterDatabase> {
  const marker = join(root, PROJECT_MARKER)
  const stat = await lstat(marker).catch((error: unknown) => (isMissing(error) ? undefined : Promise.reject(error)))
  if (stat === undefined || !stat.isFile()) throw new UsageError(`${root} is not a project made by xonava init (no ${PROJECT_MARKER}). Fix: run generate entity in a project, or pass --dir <project>.`)
  let parsed: unknown
  try { parsed = JSON.parse(await readFile(marker, "utf8")) } catch { throw new UsageError(`${PROJECT_MARKER} is not valid JSON. Fix: restore the file that xonava init wrote.`) }
  const database = (parsed as { database?: unknown }).database
  if (typeof database !== "string" || !isStarterDatabase(database)) throw new UsageError(`${PROJECT_MARKER} names no supported database. Fix: set "database" to pg, mysql or d1.`)
  return database
}

/** The application's own migrations as they are on disk; a symbolic link among them is refused rather than read. */
async function migrationFiles(root: string): Promise<MigrationFile[]> {
  const directory = join(root, "migrations")
  const stat = await lstat(directory).catch((error: unknown) => (isMissing(error) ? undefined : Promise.reject(error)))
  if (stat === undefined) return []
  if (!stat.isDirectory()) throw new UsageError("migrations is not a directory. Fix: restore the project's migrations folder.")
  const migrations: MigrationFile[] = []
  for (const file of (await readdir(directory)).filter((name) => name.endsWith(".sql")).sort()) {
    const entry = await lstat(join(directory, file))
    if (!entry.isFile()) throw new UsageError(`migrations/${file} is not a regular file. Fix: remove the link or the folder entry; nothing was written.`)
    migrations.push({ file, sql: await readFile(join(directory, file), "utf8") })
  }
  return migrations
}

function report(action: string, dryRun: boolean, files: readonly PlannedFile[], check: { conflicts: readonly string[]; problems: readonly string[] }, wiring: readonly string[], written: readonly string[]): ScaffoldResult {
  const refused = check.conflicts.length > 0 || check.problems.length > 0
  const lines: string[] = []
  if (refused) {
    if (check.problems.length > 0) lines.push(...check.problems.map((problem) => `- ${problem}`))
    if (check.conflicts.length > 0) lines.push(`These files already exist, so nothing was written. Fix: move them or choose another location:`, ...check.conflicts.map((path) => `- ${path}`))
  } else if (dryRun) {
    lines.push(`Would write ${files.length} file(s), nothing changed:`, ...files.map((file) => `  ${file.path}`))
  } else {
    lines.push(`Wrote ${written.length} file(s):`, ...written.map((path) => `  ${path}`))
  }
  if (!refused && wiring.length > 0) lines.push("", "Wire these by hand (the command does not edit existing files):", ...wiring)
  return {
    exitCode: refused ? EXIT.notApplied : EXIT.ok,
    action, dryRun, files: files.map((file) => file.path), conflicts: check.conflicts, problems: check.problems, wiring,
    text: lines.join("\n"),
  }
}

/**
 * Runs `init` or `generate entity`. It plans every file first, refuses the whole plan when a path leaves the target, crosses a symbolic
 * link or already exists, and writes nothing on a dry run. It never reads the network and never runs an install.
 */
export async function runScaffold(command: ScaffoldCommand, cwd: string, version: string = ownVersion()): Promise<ScaffoldResult> {
  if (command.kind === "init") {
    const dir = resolve(cwd, command.dir)
    const name = validateProjectName(basename(dir))
    const files = planProject(command.database, name, version)
    const check = await checkTargets(dir, files)
    const written = check.conflicts.length > 0 || check.problems.length > 0 || command.dryRun ? [] : await writePlannedFiles(dir, files).then(() => files.map((file) => file.path))
    const wiring = [`Next: cd ${command.dir}, npm install, then follow README.md (${command.database}).`]
    return report("init", command.dryRun, files, check, check.conflicts.length > 0 || check.problems.length > 0 ? [] : wiring, written)
  }
  const root = resolve(cwd, command.dir)
  const database = await projectDatabase(root)
  const plan = planEntity({ database, name: command.name, fields: command.fields, migrations: await migrationFiles(root) })
  const check = await checkTargets(root, plan.files)
  const written = check.conflicts.length > 0 || check.problems.length > 0 || command.dryRun ? [] : await writePlannedFiles(root, plan.files).then(() => plan.files.map((file) => file.path))
  return report("generate.entity", command.dryRun, plan.files, check, plan.wiring, written)
}
