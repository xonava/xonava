import { defineOperationsConfig, createAdminRunner, type AdminResult, type OperationsConfig } from "@xonava/core/admin"
import { parseCommandLine, UsageError } from "./args"
import { classifyFailure, EXIT, type ExitCode } from "./exitCodes"
import { configFailureReport, runDoctor, type DoctorProject, type DoctorReport } from "./doctor"
import { renderDoctor, renderResult } from "./render"
import { runAuditCommand, type CliAuditChain } from "./auditChain"

/** An operations config as loaded from the user's module, with the optional hook that releases its connections. */
export interface LoadedOperations {
  readonly config: OperationsConfig
  /** What the project's code needs from its stores, for `xonava doctor`; absent when the module exports none. */
  readonly project?: DoctorProject
  /** The tamper-evident audit chain handle, for `xonava audit ...`; absent when the module exports none. */
  readonly auditChain?: CliAuditChain
  readonly close?: () => Promise<void> | void
}

export interface CliIo {
  readonly stdout: (text: string) => void
  readonly stderr: (text: string) => void
  /** Loads the config module at `path`. The process wrapper imports it; tests pass in-memory ports. */
  readonly loadConfig: (path: string) => Promise<LoadedOperations>
  /** Aborted by SIGINT (or any caller cancellation): the running action stops and the exit code is 130. */
  readonly signal: AbortSignal
  readonly env?: Readonly<Record<string, string | undefined>>
}

function emit(io: CliIo, json: boolean, ok: boolean, payload: Readonly<Record<string, unknown>>, text: string, toStdout = false): void {
  if (json) io.stdout(`${JSON.stringify({ ok, ...payload })}\n`)
  else (ok || toStdout ? io.stdout : io.stderr)(`${text}\n`)
}

/**
 * Whether a finished action should exit nonzero: a state change that was refused is not a success. A schema status is a success only
 * when the schema is current (or, for a dry run, when an apply would run), so a script can gate a deploy on it.
 */
function exitFor(result: AdminResult, presentation?: "dry-run"): ExitCode {
  const record = result as { applied?: unknown; state?: unknown; canApply?: unknown; reason?: unknown; failed?: unknown }
  if (typeof record.state === "string" && typeof record.canApply === "boolean") return (presentation === "dry-run" ? record.canApply : record.state === "current") ? EXIT.ok : EXIT.notApplied
  if (record.applied === false) return record.failed !== undefined ? EXIT.failure : record.reason === "ABORTED" ? EXIT.interrupted : record.reason === "DEADLINE" ? EXIT.timeout : EXIT.notApplied
  const stoppedBy = (result as { stoppedBy?: unknown }).stoppedBy
  if (stoppedBy === "error") return EXIT.failure
  if (stoppedBy === "aborted") return EXIT.interrupted
  return EXIT.ok
}

/**
 * Runs one command line and returns the process exit code. It never throws and never exits the process: the wrapper does.
 * Every action runs through the core admin runner, so the application's authorization, ports, fencing and audit apply; this layer
 * only parses arguments, loads the config, forwards cancellation and prints the result.
 */
export async function runCli(argv: readonly string[], io: CliIo): Promise<number> {
  let json = argv.includes("--json")
  let loaded: LoadedOperations | undefined
  try {
    const command = parseCommandLine(argv, io.env ?? {})
    if (command.kind === "help") { io.stdout(`${command.text}\n`); return EXIT.ok }
    json = command.globals.json
    if (command.globals.config === undefined) throw new UsageError("No operations config module was given, so there is nothing to act on. Fix: pass --config <module> or set XONAVA_CONFIG.")
    const runOptions = { signal: io.signal, ...(command.globals.timeoutMs === undefined ? {} : { timeoutMs: command.globals.timeoutMs }) }
    if (command.kind === "doctor") {
      let report: DoctorReport
      try {
        loaded = await io.loadConfig(command.globals.config)
        const config = defineOperationsConfig(loaded.config)
        report = await runDoctor({ config, project: loaded.project ?? {}, signal: io.signal, status: () => createAdminRunner(config).run({ action: "schema.status" }, runOptions) })
      } catch (error) {
        // A config that cannot load is the first failed check, not a crash; an interrupt or deadline still ends the run as one.
        if (io.signal.aborted || (error instanceof UsageError)) throw error
        report = configFailureReport(error)
      }
      // A failed check is a wiring problem: the configuration exit code, whichever check it was.
      const exitCode = report.failed > 0 ? EXIT.configuration : EXIT.ok
      emit(io, json, exitCode === EXIT.ok, { action: "doctor", exitCode, result: report }, renderDoctor(report), true)
      return exitCode
    }
    if (command.kind === "audit") {
      loaded = await io.loadConfig(command.globals.config)
      const run = await runAuditCommand(command.command, loaded.auditChain, io.stdout)
      // An export to stdout is the file itself: nothing is added to it.
      if (run.text !== "") emit(io, json, run.exitCode === EXIT.ok, { action: `audit.${command.command.name}`, exitCode: run.exitCode, result: run.payload }, run.text, true)
      return run.exitCode
    }
    loaded = await io.loadConfig(command.globals.config)
    const config = defineOperationsConfig(loaded.config)
    const result = await createAdminRunner(config).run(command.action, runOptions)
    const exitCode = exitFor(result, command.presentation)
    emit(io, json, exitCode === EXIT.ok, { action: command.action.action, exitCode, result }, renderResult(String(command.action.action), result, command.presentation), command.action.action === "schema.status")
    return exitCode
  } catch (error) {
    const failure = classifyFailure(error, io.signal.aborted)
    const committed = (error as { result?: unknown } | null)?.result
    emit(io, json, false, { exitCode: failure.exitCode, error: { code: failure.code, message: failure.message }, ...(committed === undefined ? {} : { result: committed }) },
      failure.exitCode === EXIT.usage ? `${failure.message}\nRun xonava --help for usage.` : `${failure.message}${failure.exitCode === EXIT.committedButFailed ? "\nThe change was applied; do not retry it blindly. Check the result and the audit trail." : ""}`)
    return failure.exitCode
  } finally {
    try { await loaded?.close?.() } catch { /* a failing close must not change the exit code of the action */ }
  }
}
