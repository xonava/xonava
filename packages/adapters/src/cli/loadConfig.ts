import { resolve } from "node:path"
import { pathToFileURL } from "node:url"
import { ConfigurationError } from "@xonava/core/domain"
import type { OperationsConfig } from "@xonava/core/admin"
import type { LoadedOperations } from "./run"
import type { DoctorProject } from "./doctor"
import type { CliAuditChain } from "./auditChain"

/**
 * Imports the operations config module. Its default export is the config (`defineOperationsConfig({...})`), or a function
 * returning it (sync or async) so a module can open its connections only when the CLI runs. A named `close` export is called when
 * the command ends, so pools do not keep the process alive. A named `project` export describes what the project's code needs
 * (entities, operations, features, read sources) for `xonava doctor`.
 */
export async function loadConfigModule(path: string): Promise<LoadedOperations> {
  let module: Record<string, unknown>
  try { module = await import(pathToFileURL(resolve(path)).href) as Record<string, unknown> } catch (error) { throw new ConfigurationError(`Cannot load the operations config module "${path}", so no ports are available. Fix: check the path, and that the module imports without error (it is loaded as ESM).`, error) }
  const exported = module.default
  const config = typeof exported === "function" ? await (exported as () => unknown)() : exported
  if (typeof config !== "object" || config === null) throw new ConfigurationError(`The operations config module "${path}" must default-export the result of defineOperationsConfig(...) or a function returning it`)
  const close = module.close
  const auditChain = module.auditChain
  if (auditChain !== undefined && (typeof auditChain !== "object" || auditChain === null || typeof (auditChain as { verify?: unknown }).verify !== "function")) throw new ConfigurationError(`The operations config module "${path}" must export \`auditChain\` as the handle createDrizzle{Pg,MySql,D1}AuditChain returns`)
  const project = module.project
  if (project !== undefined && (typeof project !== "object" || project === null)) throw new ConfigurationError(`The operations config module "${path}" must export \`project\` as an object (see DoctorProject)`)
  return { config: config as OperationsConfig, ...(project === undefined ? {} : { project: project as DoctorProject }), ...(auditChain === undefined ? {} : { auditChain: auditChain as CliAuditChain }), ...(typeof close === "function" ? { close: close as () => Promise<void> | void } : {}) }
}
