import type { AbacPolicy } from "@xonava/core/domain"
import type { PgDatabaseLike } from "../pgSession"
import { assertRowSecurityDefinition, ROW_SECURITY_SCHEMA, type PgRowSecurityDefinition } from "./definition"
import { generatePgRowSecurity, type PgRowSecurityScript } from "./generate"
import { applyRowSecurityContext, assertSigningKey, rowSecurityContext, signingKeyPads, type PgRowSecurityClaims, type PgRowSecuritySession, type PgRowSecurityStale } from "./context"
import { checkPgRowSecurity, diffPgRowSecurity, type PgRowSecurityDifference, type PgRowSecurityQuery } from "./inspect"
import type { DoctorCheck } from "../../cli/doctor"

export type { PgRowSecurityActions, PgRowSecurityDefinition, PgRowSecurityTable } from "./definition"
export type { PgRowSecurityPolicyStatement, PgRowSecurityScript } from "./generate"
export type { PgRowSecurityClaims, PgRowSecuritySession, PgRowSecurityStale } from "./context"
export type { PgRowSecurityDifference, PgRowSecurityQuery } from "./inspect"

export interface PgRowSecurityOptions extends PgRowSecurityDefinition {
  /** At least 32 bytes, from a secrets provider. Needed to set a context and to install the key; not to generate SQL. */
  readonly signingKey?: string | Uint8Array
  /** Called when a transaction applies a policy the generated SQL does not know (its rows are refused). Default: a process warning. */
  readonly onStale?: (stale: PgRowSecurityStale) => void
}

export interface PgRowSecurity {
  /** The script that turns row security on. `policies` is every policy of the declared modules, for every tenant. */
  generate(policies: readonly AbacPolicy[]): PgRowSecurityScript
  /** The context of one request: resolved in each transaction, so it is never carried to another. */
  session(claims: () => PgRowSecurityClaims | Promise<PgRowSecurityClaims>): PgRowSecuritySession
  /** Runs raw or Drizzle statements (search, aggregates, custom queries) in a transaction with the context set. */
  transaction<T>(db: PgDatabaseLike, claims: PgRowSecurityClaims, work: (transaction: PgDatabaseLike) => Promise<T>): Promise<T>
  /** Stores the signing key, as the owner of the generated schema, after the script was applied. */
  installSigningKey(owner: PgRowSecurityQuery): Promise<void>
  diff(policies: readonly AbacPolicy[], db: PgRowSecurityQuery): Promise<PgRowSecurityDifference[]>
  check(policies: readonly AbacPolicy[], db: PgRowSecurityQuery): Promise<DoctorCheck[]>
}

/**
 * PostgreSQL row level security generated from ABAC policies: a second line of defence under the repository scope. The application's
 * authorization stays the authority; this only makes the database refuse rows when a query skips the repository or forgets a filter.
 */
export function definePgRowSecurity(options: PgRowSecurityOptions): PgRowSecurity {
  assertRowSecurityDefinition(options)
  const definition: PgRowSecurityDefinition = Object.freeze({
    appRole: options.appRole,
    ...(options.maintenanceRole === undefined ? {} : { maintenanceRole: options.maintenanceRole }),
    tables: Object.freeze([...options.tables]),
  })
  const onStale = options.onStale ?? ((stale: PgRowSecurityStale) => process.emitWarning(`Row security SQL is stale for ${stale.keys.join(", ")}: those rows are refused. Fix: run \`xonava rls sql\` and apply it.`, "XonavaRowSecurityStale"))
  const session: PgRowSecurity["session"] = (claims) => {
    const key = assertSigningKey(options.signingKey)
    return Object.freeze({
      async apply(transaction: PgDatabaseLike): Promise<void> {
        await applyRowSecurityContext(transaction, rowSecurityContext(definition, await claims()), key, onStale)
      },
    })
  }
  return Object.freeze({
    generate: (policies: readonly AbacPolicy[]) => generatePgRowSecurity(definition, policies),
    session,
    transaction<T>(db: PgDatabaseLike, claims: PgRowSecurityClaims, work: (transaction: PgDatabaseLike) => Promise<T>): Promise<T> {
      const context = session(() => claims)
      return db.transaction(async (tx) => {
        await context.apply(tx)
        return work(tx)
      })
    },
    async installSigningKey(owner: PgRowSecurityQuery): Promise<void> {
      const { inner, outer } = signingKeyPads(assertSigningKey(options.signingKey))
      await owner.query(`INSERT INTO ${ROW_SECURITY_SCHEMA}.signing_key (id, inner_key, outer_key) VALUES (TRUE, $1, $2) ON CONFLICT (id) DO UPDATE SET inner_key = EXCLUDED.inner_key, outer_key = EXCLUDED.outer_key`, [inner, outer])
    },
    diff: (policies: readonly AbacPolicy[], db: PgRowSecurityQuery) => diffPgRowSecurity(definition, generatePgRowSecurity(definition, policies), db),
    check: (policies: readonly AbacPolicy[], db: PgRowSecurityQuery) => checkPgRowSecurity(definition, policies, db),
  })
}

/** The `rowSecurity` entry of the CLI config's `project` export: what `xonava rls sql`, `rls diff` and `doctor` run. */
export function pgRowSecurityProject(args: { readonly rowSecurity: PgRowSecurity; readonly policies: () => readonly AbacPolicy[] | Promise<readonly AbacPolicy[]>; readonly db: PgRowSecurityQuery }) {
  return Object.freeze({
    sql: async () => args.rowSecurity.generate(await args.policies()).sql,
    diff: async () => args.rowSecurity.diff(await args.policies(), args.db),
    check: async () => args.rowSecurity.check(await args.policies(), args.db),
  })
}
