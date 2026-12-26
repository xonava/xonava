import { ConfigurationError } from "@xonava/core/domain"
import { addDomainsCommand, FRAMEWORK_TABLE_DOMAINS, type FrameworkDatabase } from "./frameworkDomains"

const MAX_CAUSE_DEPTH = 6

/** How each database says that a table does not exist: its machine code where it has one, and the name in its message. */
const MISSING_TABLE: Readonly<Record<FrameworkDatabase, { readonly codes?: readonly unknown[]; readonly name: RegExp }>> = {
  postgres: { codes: ["42P01"], name: /relation "(?:[^".]+\.)?([^".]+)" does not exist/ },
  mysql: { codes: ["ER_NO_SUCH_TABLE", 1146], name: /Table '(?:[^'.]+\.)?([^'.]+)' doesn't exist/ },
  // D1 reports SQLite failures without a code.
  d1: { name: /no such table: (?:\w+\.)?(\w+)/ },
}

/**
 * The error for a statement that failed because a framework table does not exist: it names the domain the table belongs to and the command
 * that adds it. Undefined for any other failure, and for a table that is not the framework's.
 */
export function missingDomainError(error: unknown, database: FrameworkDatabase): ConfigurationError | undefined {
  const { codes, name } = MISSING_TABLE[database]
  let current = error
  for (let depth = 0; depth < MAX_CAUSE_DEPTH && typeof current === "object" && current !== null; depth++) {
    const { code, errno, message, cause } = current as { code?: unknown; errno?: unknown; message?: unknown; cause?: unknown }
    const table = typeof message === "string" && (codes === undefined || codes.includes(code) || codes.includes(errno)) ? name.exec(message)?.[1] : undefined
    const domain = table === undefined ? undefined : FRAMEWORK_TABLE_DOMAINS[database].get(table)
    if (domain !== undefined && domain !== "reference") {
      return new ConfigurationError(`The table ${table!} does not exist: the domain ${domain} was not applied to this database. Fix: run \`${addDomainsCommand([domain])}\`.`, { domain, table: table! })
    }
    current = cause
  }
  return undefined
}

type Method = (this: unknown, ...args: unknown[]) => unknown

const explaining = (method: Method, database: FrameworkDatabase): Method => function (this: unknown, ...args) {
  const result = method.apply(this, args)
  return result instanceof Promise ? result.catch((error: unknown) => { throw missingDomainError(error, database) ?? error }) : result
}

/**
 * Makes the asynchronous methods of a store explain a missing table (see `missingDomainError`); any other result or failure passes
 * through unchanged. Takes a class prototype, whose methods it replaces, or a store object: a frozen one is copied, another is changed in place.
 */
export function explainMissingDomain<T extends object>(store: T, database: FrameworkDatabase): T {
  const frozen = Object.isFrozen(store)
  const target = frozen ? { ...store } : store
  const parent = Object.getPrototypeOf(target) as object
  const members = { ...(parent === Object.prototype ? {} : Object.getOwnPropertyDescriptors(parent)), ...Object.getOwnPropertyDescriptors(target) }
  for (const [key, descriptor] of Object.entries(members)) {
    if (key !== "constructor" && typeof descriptor.value === "function") Object.defineProperty(target, key, { ...descriptor, value: explaining(descriptor.value as Method, database) })
  }
  return frozen ? Object.freeze(target) : target
}
