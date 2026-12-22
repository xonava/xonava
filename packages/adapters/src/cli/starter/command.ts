import { parseArgs } from "node:util"
import { UsageError } from "../args"
import { isStarterDatabase, parseFieldSpecs, STARTER_DATABASES, type FieldSpec, type StarterDatabase } from "./names"

export type ScaffoldCommand =
  | { readonly kind: "init"; readonly dir: string; readonly database: StarterDatabase; readonly dryRun: boolean; readonly json: boolean }
  | { readonly kind: "entity"; readonly dir: string; readonly name: string; readonly fields: readonly FieldSpec[]; readonly dryRun: boolean; readonly json: boolean }

export const SCAFFOLD_USAGE = [
  "Usage: xonava init <dir> [--database pg|mysql|d1] [--dry-run] [--json]",
  "       xonava generate entity <name> --field name:type ... [--dir <project>] [--dry-run] [--json]",
  "",
  "init writes a small working project: one entity with an ownership policy (members act only on rows they own), one migration, one test and a README.",
  "The database is pg (PostgreSQL, the default), mysql (MySQL 8) or d1 (Cloudflare D1, run on Miniflare). The HTTP framework is Hono.",
  "generate entity writes the entity, its table and migration, and a test of its default deny policy into an existing project, and prints what to wire by hand.",
  "Field types: string, integer, boolean. Nothing is installed or fetched, and no existing file is ever overwritten.",
].join("\n")

const OPTIONS = {
  database: { type: "string" }, field: { type: "string", multiple: true }, dir: { type: "string" },
  "dry-run": { type: "boolean" }, json: { type: "boolean" }, help: { type: "boolean", short: "h" },
} as const

/** Parses `init` and `generate` command lines, which take their own flags. Validation is the same as for the other commands. */
export function parseScaffoldCommand(argv: readonly string[]): ScaffoldCommand | "help" {
  let parsed: ReturnType<typeof parseArgs<{ options: typeof OPTIONS; allowPositionals: true; strict: true }>>
  try { parsed = parseArgs({ args: [...argv], options: OPTIONS, allowPositionals: true, strict: true }) } catch (error) {
    throw new UsageError(`The command line was refused: ${error instanceof Error ? error.message : "Invalid command line"} Fix: run xonava ${argv[0]} --help to see the accepted flags.`)
  }
  const { values, positionals } = parsed
  if (values.help === true) return "help"
  const [group, ...rest] = positionals
  const dryRun = values["dry-run"] === true
  const json = values.json === true
  if (group === "init") {
    if (rest.length !== 1) throw new UsageError("init takes one directory. Fix: run xonava init <dir>.")
    if (values.field !== undefined || values.dir !== undefined) throw new UsageError("--field and --dir do not apply to init. Fix: remove them; init creates a new project in <dir>.")
    const database = values.database ?? "pg"
    if (!isStarterDatabase(database)) throw new UsageError(`--database must be one of ${STARTER_DATABASES.join(", ")}, not "${database}". Fix: pass a supported database.`)
    return { kind: "init", dir: rest[0]!, database, dryRun, json }
  }
  if (group === "generate") {
    if (rest.length !== 2 || rest[0] !== "entity") throw new UsageError("generate takes the kind entity and a name. Fix: run xonava generate entity <name> --field name:type.")
    if (values.database !== undefined) throw new UsageError("--database does not apply to generate: the project's own database is read from xonava.project.json. Fix: remove it.")
    return { kind: "entity", dir: values.dir ?? ".", name: rest[1]!, fields: parseFieldSpecs(values.field ?? []), dryRun, json }
  }
  throw new UsageError(`Unknown command "${group ?? ""}" is not a scaffolding command. Fix: run xonava init <dir> or xonava generate entity <name>.`)
}
