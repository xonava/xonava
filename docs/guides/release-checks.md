# How releases are checked

A green unit and interface suite shows shape, not provider behaviour. A release is therefore checked against real PostgreSQL, MySQL and D1 (Miniflare) with the commands below. Nothing the checks produce is committed to the repository; see [release evidence](../governance.md#release-evidence).

## Everyday checks

- `npm run lint`, `npm run typecheck`, `npm run build` and `npm test` cover the three packages.
- `npm run verify` runs the fast repository checks, each also available on its own:
  - `verify:version`: the three packages share one version and pin each other exactly (see [versioning](../governance.md#versioning)), and each package exports exactly the approved public API in `docs/governance/public-api-manifest.json`.
  - `verify:docs`: documentation links and examples.
  - `verify:generated-surface`: the built output contains no removed directories or stale references.
  - `verify:openapi`: the OpenAPI document generated for a fixture application equals the committed baseline `docs/governance/openapi-baseline.json` (see [the OpenAPI contract check](#openapi-contract-check)).
  - `verify:architecture`: no import cycles, no orphaned modules, no removed legacy names, standalone bundles for the independent capabilities, and one canonical JSON implementation. `verify:ownership` rejects generic module owners such as `utils` or `misc`.
  - `verify:fixtures`: the test fixtures, the published migrations and the conformance vectors agree, and no consumer code leaks into the framework-owned fixtures.
  - `verify:core-purity`: `@xonava/core` stays dependency-free (no runtime package or Node imports, no Node globals, no dependencies).
  - `verify:toolchain`: `package.json` declares the one npm version (`packageManager`), and every workflow job that runs npm or node installs it through `.github/actions/setup-toolchain` instead of naming a version. CI, the release check and publish therefore refuse the same lockfile.
  - `verify:hardening`: the repository-wide hardening rules.
- `npm run verify:isolation` runs the D1 integration, conformance, race and crash suites to show that the framework works without any consumer application. It is slow, so it is not part of `verify`.
- `npm run bench` compares hot-path benchmarks with `benchmarks/baseline.json`; `npm run bench:update-baseline` rewrites it after a reviewed change.
- `npm run test:verification` tests the verification scripts themselves.

## OpenAPI contract check

`npm run verify:openapi` (also a CI step, after the build) generates the OpenAPI document of a fixture application with the built `@xonava/adapters/openapi` and requires it to be byte-for-byte the committed baseline, `docs/governance/openapi-baseline.json`. When it differs, the check compares the two with `diffOpenApiDocuments`, prints every change marked `BREAKING` or `additive`, and fails. It never accepts a breaking change by itself: the author declares it by running `node scripts/verification/verifyOpenApiBaseline.mjs --update-baseline` and committing the baseline in the same pull request, so the contract diff is part of the review. Additive and metadata-only differences fail too, so the baseline never lags behind the generator. The script's tests (`scripts/verification/openApiBaseline.test.mjs`) run in `npm run test:verification` and need a built workspace. How to use the comparison for your own application is in [serve your API docs and guard the contract](serve-api-docs.md#guard-the-contract-in-ci).

## Database suites

Set `FRAMEWORK_TEST_PG_URL` and `FRAMEWORK_TEST_MYSQL_URL` for PostgreSQL and MySQL. D1 runs locally in Miniflare. For each database `<db>` (`pg`, `mysql`, `d1`):

- `npm run test:integration:<db>`: repository, transaction and store behaviour.
- `npm run test:conformance:<db>`: the guarantee suite (see [capabilities](../reference/capabilities.md)).
- `npm run test:race:<db>`: concurrent writers.
- `npm run test:scale:<db>`: the [scale suite](#scale-suite). Release check only; it is not a pull-request job.
- `npm run test:crash:<db>`: forced process termination at each failpoint, with a fresh verifier process. `FRAMEWORK_CRASH_REPETITIONS` sets the repetitions.
- `npm run soak` runs the 30-minute soak.

The D1 suites also run on libSQL, on a local database file: `npm run test:<integration|conformance|race|scale|crash>:libsql`. They are the same files, with `FRAMEWORK_SQLITE_ENGINE=libsql` choosing the database. `test:integration:libsql` leaves out the two suites of the Workers runtime itself (R2 and the field encryption Worker), and adds one in which several processes write one file. Their records go to a directory of their own and never count as D1 evidence.

## The release check

`npm run verify:release` is the check a release must pass. It runs lint, build, `verify`, `verify:isolation`, the unit tests and core coverage, the integration, conformance, race and scale suites on all three databases (and the D1 ones on libSQL too), the differential suites at release volume, and every crash failpoint 20 times on every database. With `FRAMEWORK_RELEASE_SOAK=1` it also runs the soak.

It fails closed: it refuses to start without both database URLs, and after the suites it re-reads what they recorded and fails unless, for this run only, the guarantee and crash records of every database are present, proven and newer than the start of the run, the crash records show at least 20 repetitions of all six failpoints with no partial commit, the differential evidence is complete, the packages are in lockstep, and the sources did not change while it ran. It never searches for evidence from earlier runs, and it rejects a run ID whose directory already exists.

The run ID is `FRAMEWORK_CONFORMANCE_RUN_ID`, or `release-<timestamp>`. The check prints a summary and writes it to `.release-check/<run id>/summary.json`; the suites write their raw records to `artifacts/framework-conformance/<run id>/`. Both directories are git-ignored. Keep them with the release, as a CI artifact or a release attachment.

### Running the release check in parallel

The `Release check` workflow (`.github/workflows/release-check.yml`, started by hand, with a `soak` input) runs the same check as one job per database instead of one long sequence. The `d1`, `pg` and `mysql` jobs each run `node scripts/verification/runReleaseCheck.mjs` with `RELEASE_CHECK_DATABASE` set: that database's integration, conformance, race, scale and crash (20 repetitions) suites, its differential suites at release volume (the `d1` job also runs lint, build, `verify`, the unit tests, core coverage and the database-free core and HTTP differentials) and, with `soak`, the 30-minute soak. All jobs share one run ID (`release-<run id>-<attempt>`), so the differential seed is the same everywhere, and each uploads its evidence as `release-evidence-<database>`. The final `summary` job downloads the three artifacts and runs the script with `RELEASE_CHECK_SUMMARIZE_ONLY` set: it merges the differential shares and applies the same validation as the local check (guarantee, crash and differential evidence present and valid for all three databases, lockstep versions) and also requires its own checkout's source digest to equal the one every job recorded. It uploads the result as `release-check-summary`. Neither option changes plain `npm run verify:release`.

The check shows that the tested cases agree on the tested databases. It does not cover your production topology, custom adapters, untested remote D1 behaviour, application policy, or advisories for dependencies (it runs offline).

## Scale suite

`npm run test:scale:<db>` seeds tables the way production grows them (100 000 rows in the biggest, `FRAMEWORK_SCALE_ROWS` changes it; nearly every job, workflow and delivery record finished, a few percent old enough to prune, a fraction of a percent due or failed), runs the analyzer, and then runs each hot query through the real store or CRUD handler. Every statement the store issued is recorded at the driver and planned with `EXPLAIN` (PostgreSQL `FORMAT JSON`, MySQL `EXPLAIN`, SQLite `EXPLAIN QUERY PLAN`). A plan fails on a sequential scan, `type: ALL` or a bare `SCAN` of a seeded table, and on an unbounded walk of a whole index. The scenarios are list pages with each total mode, an offset page, the refusal of a page past `maxOffset` (which must issue no statement), a cursor page on a text primary key, prefix search, full-text search, the job claim, the schedule claim, job, workflow and outbox admin lists, outbox and inbox due discovery, and the job, workflow, delivery, audit and outbox-table prunes. A scenario also fails when none of its statements names its table, so a store that stops issuing the query cannot pass.

On D1 the same scenarios assert the `rows_read` the driver reports for the whole operation against a per-scenario budget (a few hundred rows for a page or a claim of ten, a few thousand for a prune batch), because D1 bills by rows read. A scan of the seeded table would read at least the seeded row count, far over every budget.

The indexes the list scenarios need are the application's own (`(grp, seq, id)` for a filtered, sorted list; `(seq, id)` for an unfiltered one), plus those the framework generates (`pgCursorSortIndexSql`, the prefix and full-text index helpers). Engine limits the suite knowingly does not assert: an exact total counts every match by design (it is only required to use an index); MySQL may prefer a filesort over index lookups for an offset in the hundreds on a table scanned with all columns, which is why the offset scenario sits at a shallow page and `maxOffset` stays the guard. A defect the suite found and the code does not yet fix is registered as a `knownGap` in the driver file (the scenario is expected to fail, so fixing the query turns the suite red until the marker is removed).

### Comparing releases

`FRAMEWORK_TEST_PG_URL=... npm run bench:compare` times a baseline (`--baseline`, a published version or `workspace`; default the latest `@xonava/core` on npm) against a candidate (`--candidate`, default the built workspace) on the same PostgreSQL server and the same deterministic data. It reports the median of paired round ratios with their spread, and says "inconclusive" instead of a number when the machine was too noisy. In the release check the pg share runs it with `--gate` and fails only on a clear slowdown that a second measurement repeats. How it works, how to read it and how to accept an intended slowdown: [performance measurements](../performance/README.md).

## Certificate sets

After the summary validates, the release check emits one certificate set per built-in adapter from its proven guarantee
evidence (`scripts/certification/emitCertificateSets.mjs`). The sets are written to `packages/adapters/dist/certificates/<adapter>.json` (a build output)
and the summary workflow uploads them as the `release-certificates` artifact. The pins (`canonicalSha256Hex` of each set)
are printed and written to `.release-check/<run ID>/certificate-digests.json`. Emission refuses the whole run when any
required guarantee has no proven evidence, when evidence was changed after the summary, or when the checkout has uncommitted
changes. To rehearse one adapter locally, run `npm run test:certificate:pg` (or `mysql`, `d1`): it runs that suite, emits its
set, and verifies the shipped file against the pin. [Built-in certificates](../spec/certification.md#built-in-certificates)
lists what the sets state and what they do not yet prove.

## Differential suites

The differential suites compare the predicate, authorization and encoding code, the HTTP handlers (fuzzed) and each SQL compiler, repository ordering and keyset pagination against the core evaluator. `npm run verify:differentials` runs them on its own; it needs both database URLs.

- **Seed.** A release run uses the seed derived from its run ID (SHA-256 of `framework-differential:<run id>`), so every release explores new cases and any run can be replayed. The release check removes `DIFFERENTIAL_SEED`, `DIFFERENTIAL_RUN`, `DIFFERENTIAL_SCALE` and `DIFFERENTIAL_REPORT_DIR` from the environment, and the runner refuses a fixed seed in a release run. A standalone run may set `DIFFERENTIAL_SEED` (unsigned 32-bit integer).
- **Volume.** `FRAMEWORK_DIFFERENTIAL_SCALE` multiplies the core case counts (default and release minimum 5). `FRAMEWORK_DIFFERENTIAL_DB_SCALE` multiplies the real-database case counts (default and release minimum 2).
- **Required properties.** Every `forAll` or `forAllAsync` call site in the suites is required, and each needs its own passing properties. Only bare named imports of those two functions, called directly with a string or template literal name, are accepted; a call site outside the suites is refused.
- **Baseline.** `scripts/verification/differentialBaseline.json` records every call site (`file::name`) and how many properties it expanded to. The runner refuses a site that disappeared or expands to fewer properties. After a reviewed addition or removal, run `node scripts/verification/differentials.mjs --update-baseline` (not allowed in a release run), review the diff, and run the check again.
- **Replaying a failure.** A failing property prints `Replay: DIFFERENTIAL_SEED=<seed> DIFFERENTIAL_RUN=<run>` together with the exact suite command. Prefix that command with the two variables to rerun only the failing case, for example `DIFFERENTIAL_SEED=<seed> DIFFERENTIAL_RUN=<run> npm run test -w @xonava/core -- src/__tests__/differential/predicateSemantics.differential.test.ts`. Without `DIFFERENTIAL_RUN`, the same seed and scale rerun the whole suite with identical cases.
- **Output.** A release run writes its reports under `.release-check/<run id>/differentials/`. A standalone run writes to `<os tmpdir>/framework-differential-<run id>`, or to `FRAMEWORK_DIFFERENTIAL_OUTPUT_DIR`, and never into the repository.

Differential testing is randomized: a pass shows that the explored cases agree, not that all inputs do. A later failure with a new seed is a defect to fix and replay, not a reason to doubt earlier runs.

## Publishing

The framework is MIT licensed (see [LICENSE](../../LICENSE)). Its three packages, `@xonava/core`, `@xonava/adapters` and
`@xonava/testing`, are published to **npmjs.org** (`https://registry.npmjs.org`, scope `@xonava`) with provenance. Each package is `"license": "MIT"`, has
`"publishConfig": { "access": "public", "provenance": true }`, and carries a `prepublishOnly` guard. Consumers install them as described in [installing](installing.md).

**Setup, once.** Publishing uses npm trusted publishing: npm accepts the workflow's OIDC identity in place of a token, and provenance is added automatically.

1. A package must exist on npm before a trusted publisher can be set, so a brand-new package is published once with an npm token stored as the `NPM_TOKEN` repository secret.
2. On npmjs.com, for each of `@xonava/core`, `@xonava/adapters` and `@xonava/testing`: Settings → Trusted Publisher → GitHub Actions, organization `xonava`, repository `xonava`, workflow `publish.yml`, no environment.
3. Then, per package, set Publishing access to "Require two-factor authentication and disallow tokens", revoke the npm token and delete the `NPM_TOKEN` secret. From then on only this workflow, running from this repository, can publish.

**The publish workflow** (`.github/workflows/publish.yml`) is manual (`workflow_dispatch`, input `dist_tag`, default `latest`; use `next` for a prerelease). It runs in this order:

1. Refuses any ref other than `main`.
2. Runs the release check above as a reusable workflow (`release-check.yml`, `workflow_call`), which emits the certificate sets as the `release-certificates` artifact.
3. Checks out the commit, runs `npm ci` and `npm run build`, then adds the certificate sets to the adapters package's `dist/certificates` directory.
4. Refuses the run if the `v<version>` tag exists on origin. A package already on npm at that version is skipped: it was published by an earlier attempt of this release that stopped part-way. Any `npm view` answer other than the version or a 404 stops the run.
5. Publishes `@xonava/core`, then `@xonava/adapters` (it depends on core), then `@xonava/testing`, each with `--tag <dist_tag>` through `scripts/release/npmPublishWithRetry.sh`, which retries once, after 90 seconds, only when npm answers 409 "Failed to save packument" (npm's answer to the first publish of a name that was unpublished earlier). Authentication is trusted publishing through the run's OIDC identity (`id-token: write`), which also signs the provenance; `NPM_TOKEN` is used only by a package with no trusted publisher yet.
6. Creates and pushes the annotated tag `v<version>` on the release commit.

Publishing is not atomic, but it is resumable. If a publish fails after an earlier package is out, fix the cause and re-run the failed job (or run the workflow again from the same `main` commit): the packages already published are skipped, the rest are published, and the tag is created last. Versions on npm cannot be republished, so a bad release is superseded by a new patch version.

**The guard** (`scripts/release/assertPublicRegistry.mjs`, run by `prepublishOnly` in each package, unit tested in `assertPublicRegistry.test.mjs`) fails closed. A publish proceeds only when all of these hold:

- the manifest is not `"private": true`, is `"license": "MIT"`, has `publishConfig.access` `"public"` and `publishConfig.provenance` `true`, and has no `publishConfig.registry` other than `https://registry.npmjs.org`;
- any registry named for this publish (`npm_config_registry`, or `npm_config_@xonava:registry`, set by a `--registry` flag, the environment or a non-default `.npmrc`) is `https://registry.npmjs.org` (a trailing slash is ignored). An unset registry is npm's default, npmjs.org, and is allowed;
- for `@xonava/adapters`: `dist/certificates/{pg,mysql,d1}.json` exist, name the matching `@xonava/adapters/drizzle-*` package and this version, and carry the `ADAPTER_BUILD_ID` of the `dist/drizzle-*/buildId.js` that will be published.

`npm publish --registry=https://npm.pkg.github.com` stops at the guard. A local dry run is `npm publish --dry-run -w packages/core`.

**Certificates.** Certificate sets are pinned to the build and the commit they were certified from, so publish them only from the release-check run for that commit. Do not publish adapters built locally without the artifact.
