/**
 * The built-in adapters that ship guarantee certificate sets (0.4.4).
 *
 * One entry per adapter. The build id, the certificate emitter and the datasource binding all read this table, so the
 * package name a datasource names as `adapter` is the same string the certificate carries as `adapter.packageName`.
 * `topology` and `failureBehavior` are the facts the certificate states about the adapter that no test observes. They are
 * DECLARATIONS: written here, reviewed with the adapter, and never inferred from the evidence. Nothing about migrations is
 * declared here: the certificate's migration state, schema version and ids are what the conformance suite read back from the
 * database's own bookkeeping table (`xonava_schema_version`) after applying the shipped migrations, and the emitter refuses
 * evidence whose observed ids differ from the migration files this build ships. `migrations` below only names where those
 * files live.
 */
export const ADAPTER_PROFILES = Object.freeze({
  pg: Object.freeze({
    key: "pg",
    packageName: "@xonava/adapters/drizzle-pg",
    /** Directory under dist/ holding the adapter's entry point and its generated buildId module. */
    directory: "drizzle-pg",
    /** Entry modules (relative to dist/, without extension). The build id covers their relative-import closure. */
    entries: ["drizzle-pg/index", "drizzle-pg/schema/index"],
    /** Directory under packages/adapters/migrations/ with the reference migrations this adapter needs. */
    migrations: "postgres",
    /** The V1_REQUIRED_GUARANTEES key for this engine. */
    requirementsKey: "postgresql",
    topology: Object.freeze({
      mode: "single-primary-postgresql",
      limits: Object.freeze({ instances: 1 }),
      assumptions: Object.freeze([
        "one PostgreSQL primary serves every write; conformance ran against one server with no replica",
        "transactions run at the connection's default isolation (READ COMMITTED); conditional UPDATEs and row locks carry the OCC and claim guarantees",
      ]),
    }),
    failureBehavior: Object.freeze({ startupWhenRequired: "reject-configuration", runtimeIfTopologyChanges: "fail-closed" }),
  }),
  mysql: Object.freeze({
    key: "mysql",
    packageName: "@xonava/adapters/drizzle-mysql",
    directory: "drizzle-mysql",
    entries: ["drizzle-mysql/index", "drizzle-mysql/schema/index"],
    migrations: "mysql",
    requirementsKey: "mysql",
    topology: Object.freeze({
      mode: "single-primary-mysql",
      limits: Object.freeze({ instances: 1 }),
      assumptions: Object.freeze([
        "one MySQL primary (InnoDB) serves every write; conformance ran against one server with no replica",
        "locking reads and conditional UPDATEs under the server's REPEATABLE READ default carry the OCC and claim guarantees",
      ]),
    }),
    failureBehavior: Object.freeze({ startupWhenRequired: "reject-configuration", runtimeIfTopologyChanges: "fail-closed" }),
  }),
  d1: Object.freeze({
    key: "d1",
    packageName: "@xonava/adapters/drizzle-d1",
    directory: "drizzle-d1",
    entries: ["drizzle-d1/index", "drizzle-d1/schema/index"],
    migrations: "d1",
    requirementsKey: "d1",
    topology: Object.freeze({
      mode: "single-database-d1",
      limits: Object.freeze({ databases: 1 }),
      assumptions: Object.freeze([
        "one D1 database; conformance ran against the local SQLite engine that Miniflare provides",
        "atomicity comes from D1 batches (a batch commits or rolls back as one); interactive transactions are not offered",
      ]),
    }),
    failureBehavior: Object.freeze({ startupWhenRequired: "reject-configuration", runtimeIfTopologyChanges: "fail-closed" }),
  }),
})

export const ADAPTER_KEYS = Object.freeze(Object.keys(ADAPTER_PROFILES))
