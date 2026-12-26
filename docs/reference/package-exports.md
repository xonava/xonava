# Public package exports

Only package export-map paths are supported APIs. Private source/dist paths are not public.

## Core

| Subpath | Purpose / major surface |
|---|---|
| `@xonava/core` | Small entity compilation and operation execution surface |
| `@xonava/core/admin` | Operator actions behind the `xonava` CLI: `defineOperationsConfig`, `createAdminRunner`, `parseAdminAction`, `AdminPortsBinding`, `staticAdminPorts`, `atomicBatchAdminPorts` (ports that plan atomic-batch commands, for D1), `MAX_BATCH_ATTEMPTS`, the `Admin*BatchPlans` planner types; the `workflows.migrate` action (`WorkflowsMigrateAction`, `AdminWorkflowPorts.registry`); the optional `JobAdminPort`, `WorkflowAdminPort` and `OutboxAdminPort` are exported from `execution`, `workflow` and `events` ([operator actions](../spec/admin.md)) |
| `@xonava/core/abac` | Permissions on their own: `createAccessControl` (decisions, read scope, write check, visible fields, explanation for one subject) and the ABAC functions `@xonava/core/domain` also exports, as the same objects ([guide](../guides/permissions-on-their-own.md)) |
| `@xonava/core/aggregate` | Named consistency boundaries and transactional cross-entity invariants |
| `@xonava/core/kernel` | Validation and definition integrity |
| `@xonava/core/domain` | Errors, principals, authority, predicates, ABAC/domain primitives |
| `@xonava/core/entity` | Entity definitions, compilation, scope/lifecycle/scalars, relations and include planning and execution (`prepareIncludes`, `resolveIncludePlan`, `structuralScopeFor`), the HTTP read-consistency route policy (`EntityReadConsistencyConfig`, `resolveReadConsistencyRoute`), opt-in public reads (`EntityPublicReadConfig`, `publicReadPolicyScope`, `assertEntityPublicRead`, `assertPublicReadIncludes`) |
| `@xonava/core/bulk` | Bulk import and export: file parsers, definition and job definitions ([guide](../guides/bulk-import-export.md)) |
| `@xonava/core/cache` | Cache service/adapter and generation semantics; `securityCachePartition`, `securityCacheScope`: which callers may share a cached answer |
| `@xonava/core/rate-limit` | Rate-limit stores, decisions, enforcement |
| `@xonava/core/telemetry` | Neutral telemetry port/events/safe attributes; `TracingPort`, span names/attributes, W3C trace-context validation; `MetricsPort`, `METRIC_NAMES` |
| `@xonava/core/temporal` | Temporal revisions, snapshots, stores, and point-in-time reconstruction |
| `@xonava/core/quota` | Quotas per tenant or subject: `createQuota`, the store contract, retention, an in-memory store |
| `@xonava/core/approval` | Approvals: `createApprovalService`, `approvalRetentionPrune` and the two stored entities ([approvals guide](../guides/approvals.md)) |
| `@xonava/core/governance` | Data governance: legal holds, business retention, subject export and erasure, subject keys ([guide](../guides/data-governance.md)) |
| `@xonava/core/encryption` | Field encryption: `createFieldEncryption`, `createSecretFieldKeys`, `reencryptFields`, `createEncryptedTemporalHistoryStore`, the declaration checks an adapter applies ([field encryption guide](../guides/field-encryption.md)) |
| `@xonava/core/resilience` | Retry/circuit-breaker/bulkhead policy; `abortSignalError` (the framework error for an aborted signal); `waitForBestEffort` (waits for work whose failure changes nothing, at most `BEST_EFFORT_WAIT_MS`) |
| `@xonava/core/rules` | Deterministic, versioned and effective-dated business-rule evaluation |
| `@xonava/core/sequence` | Transaction-bound scoped sequential-number allocation and formatting |
| `@xonava/core/object-store` | Object-store contract |
| `@xonava/core/health` | Health contracts |
| `@xonava/core/notifications` | Notifications: `defineNotification`, `createNotifications` (inbox, preferences, channels, live signals), the store and channel ports, and an in-memory store ([guide](../guides/notifications.md)) |
| `@xonava/core/webhooks` | Outbound and inbound webhooks: Standard Webhooks signatures, the destination guard, delivery, management operations and the receiver |
| `@xonava/core/secrets` | Opaque secret contract: `secretReference`, `isSecretReference`, `SecretProvider`, `SecretValue` (with the optional `version` read) |
| `@xonava/core/live` | Live updates: `defineLiveTopic`, `createLiveHub`, the `LiveBus` contract with `createInMemoryLiveBus`, `publishLiveSignals` and `revokeLiveConnections`; for entities `defineEntityLiveTopics`, `publishLiveChange` and `liveChangeEffect` ([guide](../guides/live-updates.md)) |
| `@xonava/core/live-client` | `createLiveClient`: the client of the live endpoint, for browsers and other runtimes with a WebSocket ([guide](../guides/live-updates.md#6-the-client)) |
| `@xonava/core/machine-identity` | Service accounts and API keys: `createMachineIdentity`, `createMachineIdentityStore`, scope catalog ([machine identity guide](../guides/machine-identity.md)) |
| `@xonava/core/feature-flags` | Trusted feature facts; `validateFeatureFlagContext`, `featureFlagContextFromOperation`, `toFlatFeatureFlagContext` / `fromFlatFeatureFlagContext` (the documented flat evaluation-context mapping); `createGuardedFeatureFlagProvider` (validation, stale-fact re-evaluation and telemetry for any provider); `emitFeatureFlagEvaluation` and the `feature_flag.evaluated` event |
| `@xonava/core/business-calendar` | Business-calendar contract; `createBusinessCalendar` over your own hours and holidays, the schedule exclusion provider, and calendar-date helpers for a time zone |
| `@xonava/core/persistence` | Provider/repository, routing, scoping, bulk/streaming/capabilities; durable codec application (`withDurableCodecs`, `encodeDurableFields`, `decodeDurableFields`, `assertEncodedDurableFields`, `assertDurablePredicate`, `assertDurableSort`, `durableFieldBindings`, `hasDurableFields`); read-source selection (`selectReadSource`, `isReadSourceSelection`, `SourceLagPort`, `primaryReadSource`, `replicaReadSource`, `assertRepositoryReadConsistency`, `reportReadSourceSelection`); savepoints (`SavepointProvider`, `SavepointOptions`, `supportsSavepoints`, `declaresSavepoints`, `savepointRollbackFailure`, `isSavepointRollbackFailure`) |
| `@xonava/core/query` | Plans, budgets, projection, consistency (`ReadConsistencyDeclaration`, `normalizeReadConsistency`, `ReadConsistencyUnprovableError`, `ReadSourceReport`), pagination/cursors/search |
| `@xonava/core/read-model` | Read-model definition/execution |
| `@xonava/core/events` | Events plus audit/idempotency/inbox/outbox/lease contracts; `issueReplayGrant`, `assertReplayGrant` and `ReplayGrant` for inbox replay; `releaseOutboxClaim` and `releaseInboxClaim` (shutdown), `releaseSignal` on the delivery runners; `NewDurableOutboxRecord`/`createDurableOutboxRecord` (provenance required) and `NewInternalOutboxRecord`/`createInternalOutboxRecord` (`kind: "internal"`) |
| `@xonava/core/operation` | `createPlanIncludeReader`, operations, services, context, budgets, deadlines, execution, raw-access grants (`issueRawDataAccessGrant`, `openRawDataAccess`); `MutationOperationContext.captureExecutionAuthority`; typed effects (`retrySafeEffect`, `commitOnlyEffect`, `isIssuedOperationEffect`, `MutationOperationContext.addEffect`, `strictEffectTyping`); `MutationOperationContext.savepoint` (opt-in `atomicity.savepoints`) |
| `@xonava/core/execution` | Jobs, schedules, retry, progress, dispatch; the retention runner and its ready-made prunes, including `assertionRetentionPrune` for D1 guard rows; the `JobStore` port with its reserve/start transition (`StartJobArgs`, `JobStartResult`, `StoredJob.reserved`) and `JobStoreCapabilities`; `EnqueueJobArgs.authority`, `StoredJob.authority`, `JobExecutionContext.authority`, `ScheduleClaim.authority`, `encodeScheduleAuthority`; the schedule create path (`createScheduleFromOperation`, `disableScheduleFromOperation`, `prepareScheduleCreate`, `scheduleCreateMatches`, `ScheduleWriteStore`, `NewSchedule`, `StoredSchedule`), implemented by the PostgreSQL, MySQL and D1 schedule stores; `DispatcherConfig.authorityRevalidator`; graceful shutdown: `createShutdownCoordinator` (`ShutdownOptions`, `ShutdownReport`), `releaseSignal` and `releaseGraceMs` on the dispatchers, `DEFAULT_RELEASE_GRACE_MS`, `MAX_RELEASE_GRACE_MS`; `JobCapacityError` (a handler with no capacity has its claim released); `JobCapacityError` (a handler with no capacity has its claim released without spending an attempt) ; `collectQueueMetrics` and `QueueStats` (queue depth and oldest age) |
| `@xonava/core/workflow` | Workflow definitions, state machine, dispatcher, store; `StartWorkflowInput.authority`, `WorkflowInstance.authority`, `WorkflowStepContext.authority`, `WorkflowDispatchOptions.authorityRevalidator`, `planWorkflowMigration`, `WorkflowMigrationPlan`, `assertIssuedWorkflowMigrationPlan`, `isIssuedWorkflowMigrationPlan`, `WORKFLOW_MIGRATABLE_STATUSES`, `startRegisteredWorkflow`, `WorkflowAdminPort.migrateVersion` ([definition pinning](../spec/workflow.md#definition-pinning-normative)); child workflows (opt-in): `WorkflowDispatchOptions.childWorkflows`, `WorkflowChildStart`, `WorkflowChildResult`, `WorkflowStepContext.childResult`, `WorkflowChildStore`, `WorkflowChildError`, `planWorkflowChildren`, `settleWorkflowChildren`, `workflowChildId`, `workflowChildSignalName` |
| `@xonava/core/security` | Scope resolution and authorized execution plans (`createAuthorizedExecutionPlan`, `createUnrestrictedMutationPlan`); durable execution authority for deferred work (`DurableExecutionAuthorityV1`, `createDurableExecutionAuthority`, `deriveDurableExecutionAuthority`, `validateDurableExecutionAuthority`, `encodeDurableExecutionAuthority`, `decodeDurableExecutionAuthority`, `resolveRunAuthority`, `ExecutionAuthorityRevalidator`, `createFactBackedAuthorityRevalidator`) |
| `@xonava/core/storage` | Attachment contract |
| `@xonava/core/bootstrap` | Definition compilation, dependency/readiness/runtime plan, startup checks (`FrameworkStartupCheck`, `frameworkSchemaCheckKey`, `FRAMEWORK_SCHEMA_VERSION_CHECK_KEY`, the prefix of the per-datasource keys; `frameworkIdempotencyScopesCheckKey`, `isFrameworkIdempotencyScopesCheckKey`, `FRAMEWORK_IDEMPOTENCY_SCOPES_CHECK_KEY` for the legacy idempotency scope check), schema guards (`createSchemaGuard`, `withSchemaGuard`, `SchemaGuard`) |
| `@xonava/core/serialization` | Canonical JSON, fingerprints, envelopes, codecs, versions, and `validateJsonSchema` / `unsupportedSchemaKeywords`: the validator of the JSON Schema subset that OpenAPI documents and route contracts use |

## Adapters

| Subpath | Purpose |
|---|---|
| `@xonava/adapters` | Deliberately small shared adapter surface |
| `@xonava/adapters/bulk` | `createBulk`: bulk jobs over the generated CRUD handlers, HTTP handlers and OpenAPI paths |
| `@xonava/adapters/http` | HTTP parsing/handler/error integration; `createApiDocsHandlers`, `ApiDocsOptions`, `ApiDocsAccess` (the shared implementation behind the served API docs); `createApiKeySessionResolver`, `createMachineIdentityHandlers`, `API_KEY_SECURITY_SCHEME` ([machine identity guide](../guides/machine-identity.md)); `readRouteQuery`, `readRouteParams`, `readRouteBody`: read a hand-written handler's request by its route contract; `createApplication` ([choose your level](../guides/choose-your-level.md)); `defineRead` and `createReadHandler`, `defineMutation` and `createMutationHandler`, `bindRoute` and `bindEntity` ([custom endpoints](../guides/custom-endpoints.md)) |
| `@xonava/adapters/migrate` | Framework schema migrators (`createPgSchemaMigrator`, `createMySqlSchemaMigrator`, `createD1SchemaMigrator`) behind `xonava migrate` and `xonava doctor`; Node only (reads the shipped migration files) |
| `@xonava/adapters/fastify` | Fastify 5 bindings for Fetch handlers and compiled CRUD routes; `fastifyApiDocsPlugin` (served API docs) |
| `@xonava/adapters/hono` | Hono 4 and 5 bindings for Fetch handlers and compiled CRUD routes; `createHonoApiDocsApp` (served API docs) |
| `@xonava/adapters/fetch` | Dependency-free Fetch router for Bun, Deno and Cloudflare Workers; `createFetchApiDocsHandler` (served API docs) |
| `@xonava/adapters/next` | Next.js App Router route handlers (no `next` dependency); `createNextApiDocsRoutes` (served API docs) |
| `@xonava/adapters/express` | Express 5 bindings for Fetch handlers and compiled CRUD routes; `createExpressApiDocsRouter` (served API docs) |
| `@xonava/adapters/openapi` | `generateOpenApiDocument`: an OpenAPI 3.1 document for the CRUD routes of compiled entity definitions and for the custom operations and hand-written endpoints declared with `defineRouteContract` (with `contractSchema`: arrays, `oneOf`, `empty`, `binary`, `text`; `isRouteContract`, `compileContractSchema`), with checked `examples`; `diffOpenApiDocuments`, `formatOpenApiDiff`: classify the differences between two documents as breaking or additive |
| `@xonava/adapters/cli` | The `xonava` command: `runCli`, `parseCommandLine`, `loadConfigModule`, `EXIT` codes; `runExplain`, the `createPgInspector` / `createMySqlInspector` / `createD1Inspector` read-only database views, and the shared plan readers (`readPgPlan`, `readMySqlPlan`, `readSqlitePlan`, `fullScansOf`) that `explain` and the scale suite both use; the package `bin` is `xonava` ([CLI reference](cli.md)) |
| `@xonava/adapters/client` | `createCrudClient`: a typed Fetch client for the CRUD routes of compiled entity definitions, with automatic idempotency keys and `If-Match` versions and a typed `consistency` read option; `createOperationClient`: the same transport for routes declared with `defineRouteContract`, typed from the contract |
| `@xonava/adapters/server` | Server-side composition/finalization; `TrustedPersistenceRouter` (`resolve`, `resolveRead`, `resolveSelected`) |
| `@xonava/adapters/live-node` | `createNodeLiveEndpoint`: live connections on a Node server, over the optional peer `ws` ([guide](../guides/live-updates.md)) |
| `@xonava/adapters/live-cloudflare` | `createDurableLiveScope`, `createLiveUpgradeForwarder` and `createDurableLiveBus`: live connections in a hibernating Durable Object per scope |
| `@xonava/adapters/live-postgres` | `createPostgresLiveBus`: the live bus over PostgreSQL `LISTEN/NOTIFY` |
| `@xonava/adapters/node` | Graceful shutdown of a Node process: `registerHttpServer` and `installShutdownSignals` (nothing is installed on import) over the coordinator of `@xonava/core/execution`; CPU-heavy jobs on worker threads: `createWorkerThreadPool`, `threadedJob`, `ThreadJobError` ([guide](../guides/scaling.md#cpu-heavy-jobs)) |
| `@xonava/adapters/drizzle-pg` | PostgreSQL reference persistence/durability implementation; `defineDrizzleEntity`; `migrateLegacyIdempotencyScopes`, `createPgLegacyIdempotencyScopeCheck`, `assertNoLegacyIdempotencyScopes` (the 0.5.0 scope migration); `createPgReplicationLagPort`, `pgDatasourceCapabilities`, provider `readSource`; `bindPgAdminPorts` (operator-CLI ports over the operation's transaction); opt-in row-level security: `definePgRowSecurity`, `pgRowSecurityProject`, provider `rowSecurity` ([guide](../guides/row-level-security.md)) |
| `@xonava/adapters/drizzle-mysql` | MySQL reference persistence/durability implementation; `defineDrizzleEntity`; `migrateLegacyIdempotencyScopes`, `createMySqlLegacyIdempotencyScopeCheck`, `assertNoLegacyIdempotencyScopes` (the 0.5.0 scope migration); `createMySqlReplicationLagPort`, `mySqlDatasourceCapabilities`, provider `readSource`; `bindMySqlAdminPorts` (operator-CLI ports over the operation's transaction) |
| `@xonava/adapters/drizzle-d1` | Cloudflare D1 reference implementation; `defineDrizzleEntity`; `createD1JobAdminBatch`, `createD1WorkflowAdminBatch`, `createD1OutboxAdminBatch`, `D1_ADMIN_WRITABLE_FIELDS` (operator actions as atomic D1 batches); `createDrizzleD1AssertionRetention` (the prune of the D1 guard table `idempotency_assertions`); `migrateLegacyIdempotencyScopes`, `createD1LegacyIdempotencyScopeCheck`, `assertNoLegacyIdempotencyScopes` (the 0.5.0 scope migration); `d1ReadSource`, `d1DatasourceCapabilities`, provider `readSource` |
| `@xonava/adapters/libsql` | `createLibsqlDatabase(client, { singleNode? })`: a `@libsql/client` client (optional peer dependency) as the D1 database shape, so the `drizzle-d1` stores run on libSQL ([guide](../guides/libsql.md)) |
| `@xonava/adapters/cache` | Reference cache adapters |
| `@xonava/adapters/storage` | Reference object storage |
| `@xonava/adapters/secrets` | Secret providers on `fetch` and Web Crypto, no SDK: `createEnvSecretProvider`, `createVaultSecretProvider` (KV v2), `createAwsSecretsManagerProvider`, `createCachingSecretProvider` (`refresh`, `invalidate`), `createSecretValue` ([secrets guide](../guides/secrets.md)) |
| `@xonava/adapters/secrets/file` | Node only. Encrypted local file secrets: `createEncryptedFileSecretProvider`, `openEncryptedSecretsFile` (`set`, `list`, `prune`, `rekey`), `generateMasterKey` ([secrets guide](../guides/secrets.md#encrypted-file-nodejs)) |
| `@xonava/adapters/opentelemetry` | `createOpenTelemetryTracing(tracer, propagator?)`: the core `TracingPort` over `@opentelemetry/api` (optional peer dependency, loaded only by this subpath); `createW3CTraceContextPropagator`; `createOpenTelemetryMetrics(meter)`, the core `MetricsPort` |
| `@xonava/adapters/openfeature` | `createOpenFeatureFlagProvider({ client, flags, ... })`: a Xonava `FeatureFlagProvider` backed by an OpenFeature client; `createXonavaOpenFeatureProvider({ provider })`: an OpenFeature server `Provider` backed by a Xonava provider; `createOpenFeatureTelemetryHook({ telemetry })` (`@openfeature/server-sdk` is an optional peer dependency, loaded only by this subpath; core has no OpenFeature dependency) |
| `@xonava/adapters/query-monitor` | `createQueryMonitor`, `monitorPg`, `monitorMySql`, `monitorD1`, `normaliseSql`, `parseShapeFile`: per-route, per-operation and per-job statement statistics without values ([guide](../guides/find-slow-queries.md)); needs `node:async_hooks` (Node.js, or Workers with `nodejs_compat`) |

## Testing

| Subpath | Purpose |
|---|---|
| `@xonava/testing` | All suite runners, including `runJobStoreReserveStartContractTests` for a `JobStore` that reserves on claim and counts the attempt at `start` |
| `@xonava/testing/contracts/approvals` | `runApprovalContractTests` and `APPROVAL_CONTRACT_ORDER`: the behaviour every provider must give the approval service |
| `@xonava/testing/repositories` | Repository contract suite |
| `@xonava/testing/predicates` | Predicate contract suite |
| `@xonava/testing/abac` | ABAC invariant suite |
| `@xonava/testing/openapi` | `assertOpenApiMatchesHandlers`: holds an OpenAPI document from `generateOpenApiDocument` to the behaviour of the real CRUD handlers and of declared routes |
| `@xonava/testing/contracts/persistence-provider` | Persistence provider contract suite |
| `@xonava/testing/contracts/atomic-batch` | Atomic batch contract suite |
| `@xonava/testing/contracts/cache-adapter` | Cache adapter contract suite |
| `@xonava/testing/contracts/live-bus` | `runLiveBusContractTests`, for any `LiveBus` |
| `@xonava/testing/contracts/secret-provider` | `runSecretProviderConformanceTests`, for any `SecretProvider` |
| `@xonava/testing/contracts/io-deadline` | Pre-I/O deadline and cancellation contract for the job, schedule and workflow stores |
| `@xonava/testing/contracts/read-consistency` | Read-consistency contract: class proof per read source, promotion inside a transaction, lag-port reading shape |
| `@xonava/testing/contracts/object-store` | Object store contract suite |
| `@xonava/testing/contracts/shared-conformance` | Shared conformance suites |

Stability follows the version policy; new/removal/semantic changes to public paths require an API/version decision.
