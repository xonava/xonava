import { parseArgs } from "node:util"
import { ValidationError } from "@xonava/core/domain"
import { generateMasterKey, openEncryptedSecretsFile, type MasterKeySource } from "../secrets/file"
import { UsageError } from "./args"

export type SecretsCommand = {
  readonly json: boolean
  readonly file: string | undefined
  readonly keyFile: string | undefined
  readonly timeoutMs: number | undefined
} & (
  | { readonly name: "set"; readonly secret: string; readonly binary: boolean }
  | { readonly name: "list" }
  | { readonly name: "prune"; readonly secret: string | undefined; readonly keep: number; readonly dryRun: boolean }
  | { readonly name: "rekey" }
  | { readonly name: "generate-key" }
)

export const SECRETS_USAGE = [
  "Usage: xonava secrets <command> [--file <path>] [--key-file <path>] [--json] [--timeout <duration>]",
  "",
  "  set <name> [--binary]        Add a version of a secret. The value is read from standard input, never from an argument",
  "  list                         Names, versions, dates and key ids (never values)",
  "  prune [name] [--keep <n>]    Delete old versions, keeping the newest n (default 1) [confirm unless --dry-run]",
  "  rekey                        Seal every version under the active master key",
  "  generate-key                 Add a new master key to the key file and make it active",
  "",
  "--file or XONAVA_SECRETS_FILE names the encrypted file. --key-file or XONAVA_MASTER_KEY_FILE names the master key file;",
  "without either, XONAVA_MASTER_KEYS holds the keys as that file's JSON. Keys are never taken from an argument.",
].join("\n")

const OPTIONS = {
  file: { type: "string" }, "key-file": { type: "string" }, json: { type: "boolean" }, timeout: { type: "string" }, help: { type: "boolean", short: "h" },
  binary: { type: "boolean" }, keep: { type: "string" }, yes: { type: "boolean" }, "dry-run": { type: "boolean" },
} as const
const COMMON = ["file", "key-file", "json", "timeout", "help"]
const COMMANDS = { set: ["binary"], list: [], prune: ["keep", "yes", "dry-run"], rekey: [], "generate-key": [] } as const
const isCommand = (name: string | undefined): name is keyof typeof COMMANDS => name !== undefined && Object.hasOwn(COMMANDS, name)

/**
 * Parses `secrets ...`. Unlike the other commands, no message repeats what was typed: a mistyped line may hold a value.
 */
export function parseSecretsCommand(argv: readonly string[], env: Readonly<Record<string, string | undefined>>, duration: (text: string) => number): SecretsCommand | "help" {
  let parsed: ReturnType<typeof parseArgs<{ options: typeof OPTIONS; allowPositionals: true; strict: true }>>
  try { parsed = parseArgs({ args: argv.slice(1), options: OPTIONS, allowPositionals: true, strict: true }) } catch {
    throw new UsageError("The secrets command line was refused: it holds an unknown option or an option without its value. A secret value is never an argument. Fix: run xonava secrets --help.")
  }
  const { values, positionals } = parsed
  if (values.help === true || positionals.length === 0) return "help"
  const [name, ...rest] = positionals
  if (!isCommand(name)) throw new UsageError("secrets takes set, list, prune, rekey or generate-key. Fix: run xonava secrets --help.")
  const allowed: readonly string[] = [...COMMON, ...COMMANDS[name]]
  for (const flag of Object.keys(values)) if (!allowed.includes(flag)) throw new UsageError(`--${flag} does not apply to secrets ${name}. Fix: remove --${flag}.`)
  const common = {
    json: values.json === true,
    file: values.file ?? env.XONAVA_SECRETS_FILE,
    keyFile: values["key-file"] ?? env.XONAVA_MASTER_KEY_FILE,
    timeoutMs: values.timeout === undefined ? undefined : duration(values.timeout),
  }
  if (name === "set") {
    if (rest.length !== 1) throw new UsageError("secrets set takes one name, and reads the value from standard input. If a value was typed as an argument, it is now in your shell history: rotate it. Fix: run xonava secrets set <name> and give the value on standard input.")
    return { ...common, name, secret: rest[0]!, binary: values.binary === true }
  }
  if (rest.length > (name === "prune" ? 1 : 0)) throw new UsageError(`secrets ${name} was given too many arguments. Fix: run xonava secrets --help.`)
  if (name !== "prune") return { ...common, name }
  const dryRun = values["dry-run"] === true
  if (dryRun === (values.yes === true)) throw new UsageError(dryRun ? "secrets prune was given both --dry-run and --yes. A dry run changes nothing. Fix: pass one of them." : "secrets prune deletes versions. Fix: pass --yes to confirm, or --dry-run to see what it would delete.")
  const keep = values.keep === undefined ? 1 : Number(values.keep)
  if (!Number.isSafeInteger(keep) || keep < 1) throw new UsageError("--keep must be a positive integer. Fix: the newest version is always kept.")
  return { ...common, name, secret: rest[0], keep, dryRun }
}

export interface SecretsRun {
  readonly env: Readonly<Record<string, string | undefined>>
  readonly signal: AbortSignal
  /** Relative paths are resolved by the file system against the working directory. */
  readonly readValue: ((name: string) => Promise<Uint8Array>) | undefined
}

export interface SecretsResult {
  readonly result: Readonly<Record<string, unknown>>
  readonly text: string
}

const needKeyFile = "No master key file was named. Fix: pass --key-file <path> or set XONAVA_MASTER_KEY_FILE."

/** The bytes of a text value: one line end that a shell or an editor added is removed, and it must be UTF-8. */
function textOf(bytes: Uint8Array): string {
  let text: string
  try { text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes) } catch { throw new ValidationError("The value is not UTF-8 text. Fix: pass --binary to store the bytes as they are.") }
  return text.replace(/\r?\n$/, "")
}

/** Runs a `secrets` command. Nothing it returns holds a value or a key. */
export async function runSecretsCommand(command: SecretsCommand, run: SecretsRun): Promise<SecretsResult> {
  const wait = command.timeoutMs === undefined ? {} : { lockTimeoutMs: command.timeoutMs }
  if (command.name === "generate-key") {
    if (command.keyFile === undefined) throw new UsageError(needKeyFile)
    const made = await generateMasterKey(command.keyFile, { ...wait, signal: run.signal })
    return { result: made, text: `${made.created ? "Created the key file with" : "Added"} master key ${made.keyId}, now active. Give every process the new key file before the next set, then run xonava secrets rekey.` }
  }
  if (command.file === undefined) throw new UsageError("No secrets file was named. Fix: pass --file <path> or set XONAVA_SECRETS_FILE.")
  const masterKeys: MasterKeySource | undefined = command.keyFile !== undefined ? { file: command.keyFile } : run.env.XONAVA_MASTER_KEYS
  if (masterKeys === undefined) throw new UsageError("No master keys were named. Fix: pass --key-file <path>, or set XONAVA_MASTER_KEY_FILE or XONAVA_MASTER_KEYS.")
  const file = openEncryptedSecretsFile({ path: command.file, masterKeys, ...wait })
  switch (command.name) {
    case "set": {
      if (run.readValue === undefined) throw new ValidationError("There is no standard input to read the value from. Fix: pipe the value into the command.")
      const bytes = await run.readValue(command.secret)
      try {
        const written = await file.set(command.secret, command.binary ? bytes : textOf(bytes), { signal: run.signal })
        return { result: written, text: `Set ${written.name} version ${written.version} (key ${written.keyId}).` }
      } finally {
        bytes.fill(0)
      }
    }
    case "list": {
      const secrets = await file.list()
      const rows = secrets.map((secret) => `${secret.name}  version ${secret.version}  ${secret.createdAt}  key ${secret.keyId}  ${secret.type}`)
      return { result: { secrets }, text: rows.length === 0 ? "The secrets file holds no secrets." : rows.join("\n") }
    }
    case "prune": {
      const { removed } = await file.prune({ ...(command.secret === undefined ? {} : { name: command.secret }), keep: command.keep, dryRun: command.dryRun, signal: run.signal })
      const summary = `${command.dryRun ? "Would delete" : "Deleted"} ${removed.length} old version${removed.length === 1 ? "" : "s"}.`
      return { result: { dryRun: command.dryRun, removed }, text: [summary, ...removed.map((entry) => `${entry.name}  version ${entry.version}`)].join("\n") }
    }
    case "rekey": {
      const done = await file.rekey({ signal: run.signal })
      return { result: done, text: `Sealed every version under key ${done.keyId} (${done.rekeyed} re-encrypted).` }
    }
  }
}
