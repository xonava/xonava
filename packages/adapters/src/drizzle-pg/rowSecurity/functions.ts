import { ROW_SECURITY_SCHEMA as S } from "./definition"

export interface RowSecurityFunction {
  readonly name: string
  readonly argumentTypes: string
  readonly statement: string
}

/**
 * Every function has a fixed search_path. A SQL body given as text is parsed when it runs, so without one a session could put its own
 * operator or function ahead of the built-in one and change what the policies read.
 */
const define = (name: string, parameters: string, argumentTypes: string, returns: string, attributes: string, body: string, searchPath = "pg_catalog, pg_temp"): RowSecurityFunction => ({
  name,
  argumentTypes,
  statement: `CREATE OR REPLACE FUNCTION ${S}.${name}(${parameters}) RETURNS ${returns} LANGUAGE sql ${attributes} SET search_path = ${searchPath} AS $body$\n${body}\n$body$;`,
})

/** The text a context signature covers besides the context: this backend and this transaction, so it cannot be replayed in another. */
export const BINDING_SQL = "pg_catalog.pg_backend_pid()::text || ':' || extract(epoch FROM pg_catalog.transaction_timestamp())::text"

/** Read once per statement through an InitPlan. PARALLEL RESTRICTED: a parallel worker has another backend pid. */
const READ = "STABLE PARALLEL RESTRICTED"

/**
 * The generated functions. None reads table rows of the application, so none can disclose one. `claims()` is the only trust decision: it
 * returns the context only when its HMAC-SHA-256, made with the key the application role cannot read, matches this transaction.
 */
export const ROW_SECURITY_FUNCTIONS: readonly RowSecurityFunction[] = [
  define("claims", "", "", "jsonb", `${READ} SECURITY DEFINER`,
    `  SELECT CASE WHEN EXISTS (
    SELECT 1 FROM ${S}.signing_key k WHERE sha256(convert_to(encode(sha256(k.outer_key || sha256(k.inner_key || convert_to(${BINDING_SQL} || E'\\n' || current_setting('xonava.context', true), 'UTF8'))), 'hex'), 'UTF8'))
      = sha256(convert_to(current_setting('xonava.mac', true), 'UTF8'))
  ) THEN current_setting('xonava.context', true)::jsonb END`),
  define("tenant", "", "", "text", READ, `  SELECT ${S}.claims() ->> 't'`),
  define("attr", "name text", "text", "text", READ, `  SELECT ${S}.claims() -> 'u' ->> name`),
  define("has", "policy_key text, fingerprint text", "text, text", "boolean", READ, `  SELECT coalesce((${S}.claims() -> 'p' -> policy_key) ? fingerprint, FALSE)`),
  // Every policy the caller applies must be one the SQL was generated from; otherwise the scope here may be wider than the application's.
  define("known", "policy_key text, fingerprints text[]", "text, text[]", "boolean", READ,
    `  SELECT CASE WHEN s.active IS NULL THEN FALSE ELSE NOT EXISTS (SELECT 1 FROM jsonb_array_elements_text(s.active) AS e(value) WHERE e.value <> ALL (fingerprints)) END
  FROM (SELECT ${S}.claims() -> 'p' -> policy_key AS active) AS s`),
  define("uuid_or_null", "value text", "text", "uuid", "IMMUTABLE PARALLEL SAFE",
    "  SELECT CASE WHEN value ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' THEN value::uuid END"),
  define("has_key", "", "", "boolean", "STABLE SECURITY DEFINER", `  SELECT EXISTS (SELECT 1 FROM ${S}.signing_key)`),
  // A fixed search_path, so the deparsed expressions compare equal whatever the caller's is.
  define("policy_fingerprint", "relation regclass, policy name", "regclass, name", "text", "STABLE",
    `  SELECT md5(concat_ws('|', pg_get_expr(p.polqual, p.polrelid), pg_get_expr(p.polwithcheck, p.polrelid), p.polcmd::text, p.polpermissive::text,
    (SELECT string_agg(r.role::regrole::text, ',' ORDER BY 1) FROM unnest(p.polroles) AS r(role))))
  FROM pg_policy p WHERE p.polrelid = relation AND p.polname = policy`, "pg_catalog"),
  define("function_fingerprint", "fn regprocedure", "regprocedure", "text", "STABLE", "  SELECT md5(pg_get_functiondef(fn))", "pg_catalog"),
]
