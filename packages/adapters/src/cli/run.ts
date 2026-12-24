import { defineOperationsConfig, createAdminRunner, type AdminResult, type OperationsConfig } from "@xonava/core/admin"
import { parseCommandLine, UsageError } from "./args"
import { classifyFailure, EXIT, type ExitCode } from "./exitCodes"
import { configFailureReport, runDoctor, type DoctorProject, type DoctorReport } from "./doctor"
import { renderDoctor, renderExplain, renderExplainShapes, renderOpenApiDiff, renderResult } from "./render"
import { readFile } from "node:fs/promises"
import { ConfigurationError } from "@xonava/core/domain"
import { runExplain } from "../explain/explain"
import { runExplainShapes } from "../explain/fromShapes"
import { MAX_SHAPE_FILE_BYTES, parseShapeFile, ShapeFileError, type QueryShapeFile } from "../query-monitor/shapeFile"
import { diffOpenApiDocuments } from "../openapi/diffOpenApi"
import type { OpenApiDocument } from "../openapi/types"
import { runAuditCommand, type CliAuditChain } from "./auditChain"
import { runScaffold } from "./starter/scaffold"
import { runSecretsCommand } from "./secrets"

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
  /** Reads a document for `openapi diff`. The process wrapper reads the file system; tests pass in-memory text. */
  readonly readText?: (path: string) => Promise<string>
  /** The directory relative paths of `init` and `generate` are resolved against; the process wrapper passes its working directory. */
  readonly cwd?: string
  /** Reads the value of `secrets set`. The process wrapper reads standard input, without echo on a terminal. */
  readonly readSecret?: (name: string, signal: AbortSignal) => Promise<Uint8Array>
}

const MAX_DOCUMENT_BYTES = 32 * 1024 * 1024

/** Reads and parses one OpenAPI document (JSON). A document that is missing, too large or not an OpenAPI object is the operator's input to fix: exit 2. */
async function readDocument(io: CliIo, path: string): Promise<OpenApiDocument> {
  let text: string
  try { text = await (io.readText ?? ((file: string) => readFile(file, "utf8")))(path) } catch { throw new UsageError(`The document "${path}" could not be read. Fix: check the path and that the file is readable.`) }
  if (text.length > MAX_DOCUMENT_BYTES) throw new UsageError(`The document "${path}" is larger than ${MAX_DOCUMENT_BYTES} bytes, so it was not compared. Fix: pass the generated OpenAPI document, not a bundle.`)
  let value: unknown
  try { value = JSON.parse(text) } catch { throw new UsageError(`The document "${path}" is not valid JSON. Fix: pass an OpenAPI document as JSON (convert YAML to JSON first).`) }
  if (typeof value !== "object" || value === null || Array.isArray(value) || typeof (value as { openapi?: unknown }).openapi !== "string" || typeof (value as { paths?: unknown }).paths !== "object") throw new UsageError(`The document "${path}" is not an OpenAPI 3 document (it needs "openapi" and "paths"). Fix: pass the document the application serves or generates.`)
  return value as OpenApiDocument
}

/** Reads a recorded shape file. It is hostile input until parsed; a refusal is the operator's input to fix: exit 2. */
async function readShapes(io: CliIo, path: string): Promise<QueryShapeFile> {
  let text: string
  try { text = await (io.readText ?? ((file: string) => readFile(file, "utf8")))(path) } catch { throw new UsageError(`The query shape file "${path}" could not be read. Fix: check the path and that the file is readable.`) }
  if (text.length > MAX_SHAPE_FILE_BYTES) throw new UsageError(`The query shape file "${path}" is larger than ${MAX_SHAPE_FILE_BYTES} bytes, so it was not read. Fix: pass a file written from monitor.exportShapes().`)
  try { return parseShapeFile(text) } catch (error) {
    if (error instanceof ShapeFileError) throw new UsageError(error.message)
    throw error
  }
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
    if (command.kind === "scaffold") {
      json = command.command.json
      const result = await runScaffold(command.command, io.cwd ?? process.cwd())
      emit(io, json, result.exitCode === EXIT.ok, { action: result.action, exitCode: result.exitCode, result: { dryRun: result.dryRun, files: result.files, conflicts: result.conflicts, problems: result.problems, wiring: result.wiring } }, result.text, result.exitCode === EXIT.ok)
      return result.exitCode
    }
    if (command.kind === "secrets") {
      json = command.command.json
      const { readSecret } = io
      const run = await runSecretsCommand(command.command, { env: io.env ?? {}, signal: io.signal, readValue: readSecret === undefined ? undefined : (name) => readSecret(name, io.signal) })
      emit(io, json, true, { action: `secrets.${command.command.name}`, exitCode: EXIT.ok, result: run.result }, run.text)
      return EXIT.ok
    }
    json = command.globals.json
    if (command.kind === "openapi-diff") {
      const diff = diffOpenApiDocuments(await readDocument(io, command.base), await readDocument(io, command.next))
      const exitCode = diff.breaking.length > 0 ? EXIT.findings : EXIT.ok
      emit(io, json, exitCode === EXIT.ok, { action: "openapi.diff", exitCode, result: { breaking: diff.breaking, additive: diff.additive } }, renderOpenApiDiff(diff), true)
      return exitCode
    }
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
    if (command.kind === "explain" && command.from !== undefined) {
      const file = await readShapes(io, command.from)
      loaded = await io.loadConfig(command.globals.config)
      defineOperationsConfig(loaded.config)
      const inspector = loaded.project?.inspector
      if (inspector === undefined) throw new ConfigurationError("The config module's `project` export has no `inspector`, so there is no database to plan against. Fix: export `project = { inspector: createPgInspector(pool) }` (or createMySqlInspector, createD1Inspector).")
      const report = await runExplainShapes({ inspector, file, signal: io.signal, ...(command.minRows === undefined ? {} : { minRows: command.minRows }), ...(command.slowMs === undefined ? {} : { slowMs: command.slowMs }) })
      const exitCode = report.errors > 0 ? EXIT.configuration : report.fullScans > 0 ? EXIT.findings : EXIT.ok
      emit(io, json, exitCode === EXIT.ok, { action: "explain", exitCode, result: report }, renderExplainShapes(report), true)
      return exitCode
    }
    if (command.kind === "explain") {
      loaded = await io.loadConfig(command.globals.config)
      defineOperationsConfig(loaded.config)
      const { inspector, queries } = loaded.project ?? {}
      if (inspector === undefined) throw new ConfigurationError("The config module's `project` export has no `inspector`, so there is no database to plan against. Fix: export `project = { inspector: createPgInspector(pool), queries: [...] }` (or createMySqlInspector, createD1Inspector).")
      if (queries === undefined || queries.length === 0) throw new ConfigurationError("The config module's `project` export declares no `queries`, so there is nothing to plan. Fix: list the statements to check as `project.queries = [{ name, sql, params }]`.")
      const report = await runExplain({ inspector, queries, signal: io.signal, ...(command.minRows === undefined ? {} : { minRows: command.minRows }) })
      // A statement that could not be planned is a wiring problem (configuration exit); a full scan of a large table is a finding.
      const exitCode = report.refused + report.errors > 0 ? EXIT.configuration : report.fullScans > 0 ? EXIT.findings : EXIT.ok
      emit(io, json, exitCode === EXIT.ok, { action: "explain", exitCode, result: report }, renderExplain(report), true)
      return exitCode
    }
    if (command.kind === "rls") {
      loaded = await io.loadConfig(command.globals.config)
      const config = defineOperationsConfig(loaded.config)
      const rowSecurity = loaded.project?.rowSecurity
      if ((config.environment.persistence as { dialect?: unknown }).dialect !== "postgresql") throw new ConfigurationError("Row level security is a PostgreSQL feature, and this config's provider is another database. Fix: on MySQL and D1 the repository scope is the enforcement; remove the rls command.")
      if (rowSecurity === undefined) throw new ConfigurationError("The config module's `project` export has no `rowSecurity`, so there is nothing to generate. Fix: export `project = { rowSecurity: pgRowSecurityProject({ rowSecurity, policies, db: pool }) }`.")
      if (command.command === "sql") {
        const script = await rowSecurity.sql()
        // The script is the output itself, so it can be piped to psql.
        if (json) emit(io, json, true, { action: "rls.sql", exitCode: EXIT.ok, result: { sql: script } }, "")
        else io.stdout(script)
        return EXIT.ok
      }
      const differences = await rowSecurity.diff()
      const exitCode = differences.length > 0 ? EXIT.findings : EXIT.ok
      emit(io, json, exitCode === EXIT.ok, { action: "rls.diff", exitCode, result: { differences } }, differences.length === 0 ? "The database matches the generated row level security." : differences.map((difference) => `${difference.object}: ${difference.problem}`).join("\n"), true)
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
