import { defineOperationsConfig, createAdminRunner, type AdminResult, type OperationsConfig } from "@xonava/core/admin"
import { parseCommandLine, UsageError } from "./args"
import { classifyFailure, EXIT, type ExitCode } from "./exitCodes"
import { renderResult } from "./render"

/** An operations config as loaded from the user's module, with the optional hook that releases its connections. */
export interface LoadedOperations {
  readonly config: OperationsConfig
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

function emit(io: CliIo, json: boolean, ok: boolean, payload: Readonly<Record<string, unknown>>, text: string): void {
  if (json) io.stdout(`${JSON.stringify({ ok, ...payload })}\n`)
  else (ok ? io.stdout : io.stderr)(`${text}\n`)
}

/** Whether a finished action should exit nonzero: a state change that was refused is not a success. */
function exitFor(result: AdminResult): ExitCode {
  const applied = (result as { applied?: unknown }).applied
  if (applied === false) return EXIT.notApplied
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
    loaded = await io.loadConfig(command.globals.config)
    const config = defineOperationsConfig(loaded.config)
    const result = await createAdminRunner(config).run(command.action, {
      signal: io.signal,
      ...(command.globals.timeoutMs === undefined ? {} : { timeoutMs: command.globals.timeoutMs }),
    })
    const exitCode = exitFor(result)
    emit(io, json, exitCode === EXIT.ok, { action: command.action.action, exitCode, result }, renderResult(String(command.action.action), result))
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
