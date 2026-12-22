import { appendFile, writeFile } from "node:fs/promises"
import { readFileSync } from "node:fs"
import { ConfigurationError } from "@xonava/core/domain"
import { decodeAuditCheckpoints, encodeAuditCheckpoint, type AuditVerification } from "@xonava/core/events"
import type { DrizzleAuditChain } from "../drizzle-shared/auditChain"
import { UsageError } from "./args"
import { EXIT, type ExitCode } from "./exitCodes"

/** What the config module exports as `auditChain`: the handle `createDrizzle{Pg,MySql,D1}AuditChain` returns. */
export type CliAuditChain = DrizzleAuditChain

export type AuditCommandName = "activate" | "link" | "verify" | "checkpoint" | "export"
export interface AuditCommand { readonly name: AuditCommandName; readonly anchors?: string; readonly out?: string; readonly limit?: number }

export const AUDIT_COMMANDS: Readonly<Record<AuditCommandName, { readonly flags: readonly string[]; readonly summary: string }>> = {
  activate: { flags: [], summary: "Turn audit protection on once: seal the records already in the table and write the signed activation record (run when every writer has the sealer)" },
  link: { flags: ["limit"], summary: "Link sealed audit records into their chains (read-write; safe to run from several processes)" },
  verify: { flags: ["anchors"], summary: "Verify the audit chains; --anchors <file> also detects deleted newest records (read-only)" },
  checkpoint: { flags: ["anchors"], summary: "Append a signed checkpoint of every chain to the --anchors <file>" },
  export: { flags: ["out"], summary: "Write a signed export of the audit chains to --out <file> (stdout when omitted)" },
}

/** Validates `audit <name>` and its flags; `parseCount` is the shared integer parser of the command table. */
export function parseAuditCommand(positionals: readonly string[], values: Readonly<Record<string, unknown>>, globals: readonly string[], parseCount: (text: string, flag: string) => number): AuditCommand {
  const name = positionals[1]
  if (name === undefined || !Object.hasOwn(AUDIT_COMMANDS, name)) throw new UsageError(`audit needs a command: ${Object.keys(AUDIT_COMMANDS).join(", ")}. Fix: run xonava --help to list the commands.`)
  if (positionals.length !== 2) throw new UsageError(`audit ${name} takes no positional arguments. Fix: pass options only.`)
  const spec = AUDIT_COMMANDS[name as AuditCommandName]
  for (const flag of Object.keys(values)) if (!globals.includes(flag) && !spec.flags.includes(flag)) throw new UsageError(`--${flag} does not apply to audit ${name}. Fix: remove --${flag}, or run xonava --help to see its flags.`)
  const anchors = values.anchors as string | undefined
  if (name === "checkpoint" && anchors === undefined) throw new UsageError("audit checkpoint needs --anchors <file>, the file the signed checkpoints are appended to. Fix: pass a path on storage the audit table's writers cannot edit.")
  return { name: name as AuditCommandName, ...(anchors === undefined ? {} : { anchors }), ...(values.out === undefined ? {} : { out: values.out as string }), ...(values.limit === undefined ? {} : { limit: parseCount(values.limit as string, "limit") }) }
}

export interface AuditRun { readonly exitCode: ExitCode; readonly payload: Readonly<Record<string, unknown>>; readonly text: string }

function describe(result: AuditVerification): string {
  const lines = [`audit chain: ${result.status}`, ...result.scopes.map((scope) => `  scope ${scope.scope}: ${scope.linked} linked, head ${scope.headSeq}${scope.prunedThroughSeq > 0 ? `, pruned through ${scope.prunedThroughSeq}` : ""}`)]
  lines.push(result.activated ? `  protection activated: ${result.unsealed} record(s) without a seal` : "  protection was never activated (or its record was removed; only an anchor exposes that): records without a seal are counted, not judged. Fix: run audit activate.", `  unprotected (no chain, not tampering): ${result.unprotected}`, `  sealed, not linked yet (a deletion here is not detected): ${result.pending.count}`, `  personal fields erased with a receipt: ${result.erased}`)
  if (!result.anchored) lines.push("  no anchor given: deleting the newest records would not be detected. Fix: publish checkpoints (audit checkpoint) and pass them with --anchors.")
  for (const finding of result.findings) lines.push(`  ${finding.kind}: ${finding.detail}`)
  return lines.join("\n")
}

export async function runAuditCommand(command: AuditCommand, chain: CliAuditChain | undefined, write: (text: string) => void): Promise<AuditRun> {
  if (chain === undefined) throw new ConfigurationError("The config module exports no `auditChain`, so there is no audit chain to act on. Fix: export the handle createDrizzlePgAuditChain, createDrizzleMySqlAuditChain or createDrizzleD1AuditChain returns, as a named export `auditChain`.")
  switch (command.name) {
    case "activate": {
      const result = await chain.activate()
      return { exitCode: EXIT.ok, payload: { ...result }, text: `activated audit protection: ${result.adopted} existing record(s) sealed; run audit link, then publish checkpoints (audit checkpoint) so the activation is anchored` }
    }
    case "link": {
      const result = await chain.link(command.limit === undefined ? {} : { limit: command.limit })
      return { exitCode: EXIT.ok, payload: { ...result }, text: `linked ${result.linked} record(s) in ${result.scopes} scope(s); ${result.conflicts} lost race(s) retried` }
    }
    case "verify": {
      const anchors = command.anchors === undefined ? undefined : decodeAuditCheckpoints(readFileSync(command.anchors, "utf8"))
      const result = await chain.verify(anchors === undefined ? {} : { anchors })
      return { exitCode: result.status === "verified" ? EXIT.ok : result.status === "tampered" ? EXIT.failure : EXIT.configuration, payload: { ...result }, text: describe(result) }
    }
    case "checkpoint": {
      const checkpoints = await chain.publishCheckpoints({ publish: (checkpoint) => appendFile(command.anchors!, `${encodeAuditCheckpoint(checkpoint)}\n`) })
      return { exitCode: EXIT.ok, payload: { checkpoints: checkpoints.length }, text: `published ${checkpoints.length} checkpoint(s) to ${command.anchors}` }
    }
    case "export": {
      let lines = 0
      if (command.out === undefined) for await (const line of chain.export()) { write(line); lines += 1 }
      else { await writeFile(command.out, ""); for await (const line of chain.export()) { await appendFile(command.out, line); lines += 1 } }
      return { exitCode: EXIT.ok, payload: { lines, out: command.out ?? null }, text: command.out === undefined ? "" : `exported ${lines} line(s) to ${command.out}` }
    }
  }
}
