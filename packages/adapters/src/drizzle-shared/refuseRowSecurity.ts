import { ConfigurationError } from "@xonava/core/domain"

/** Row level security is a PostgreSQL feature: a provider of another database refuses the option rather than ignore it. */
export function refuseRowSecurity(args: object, database: "MySQL" | "D1"): void {
  if ((args as { rowSecurity?: unknown }).rowSecurity !== undefined) throw new ConfigurationError(`${database} has no row level security, so \`rowSecurity\` would protect nothing. Fix: remove the option; on ${database} the repository scope is the enforcement. Row level security needs the PostgreSQL provider.`)
}
