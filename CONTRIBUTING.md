# Contributing

This repository is a TypeScript npm workspace with three packages: `packages/core`, `packages/adapters`, and `packages/testing`, plus two private example applications under `examples/`. To build an application with Xonava rather than change Xonava, start with [getting started](docs/guides/getting-started.md). Before changing code, read the [architecture rules](docs/architecture.md#contributor-rules). They define where code belongs and what it must not import.

## Prerequisites

- Node.js 22 or later.
- npm. The repository uses npm workspaces and commits `package-lock.json`.

## Setup

```sh
npm install
```

Node 22 or newer is required. The npm version is declared once, in `package.json` `packageManager`, and CI, the release check and publish install exactly that (`.github/actions/setup-toolchain`); Node 22 ships npm 10, which accepts lockfiles that npm 11 refuses, so install it locally with `npx -y npm@<that version> install` before you change `package-lock.json`. `npm run verify:toolchain` fails when a workflow disagrees. npm 12 runs dependency install scripts only when they are approved; the two this
repository needs (`esbuild`, and `workerd` for the local D1 runtime) are approved in the `allowScripts` field of
`package.json`. When either is updated, approve the new version with `npm install-scripts approve esbuild workerd`.

## Everyday checks

| Command | What it does |
| --- | --- |
| `npm run build` | Cleans generated output, builds every workspace, and verifies the generated surface |
| `npm run typecheck` | Type-checks every workspace |
| `npm run lint` | Lints every workspace with zero warnings allowed |
| `npm test` | Runs the unit suites of every workspace. It needs no database. |
| `npm run test:coverage -w @xonava/core` | Runs core unit tests with coverage thresholds |
| `npx vitest run tests/faults` in `packages/testing` | Breaks every outside call of the main flows, one at a time. Part of `npm test`; see [Failure tests](docs/guides/writing-and-testing-adapters.md#failure-tests) for adding a flow |
| `npm run test:mutation` | Stryker mutation testing of core and adapters. Enforcing: exits non-zero below the gate (core 80 %, adapters 70 %). It is not part of `npm test` or any verify script |
| `npm run verify:docs` | Checks documentation links, public import paths, and canonical references |
| `npm run verify:examples` | Checks that the examples import only public exports, are private and pinned, and that every code block of the getting-started guide is copied from them |
| `npm run test:examples:installed` | Packs the three packages, installs the tarballs with a copy of `examples/hono-postgres` into a fresh directory outside the workspace, then typechecks and tests it there. Fails if a package's `files` or `exports` omit something the example needs. Needs `DATABASE_URL` |
| `npm run build:examples`, `typecheck:examples`, `lint:examples`, `test:examples` | Build, type-check, lint and test the applications under `examples/`. Run `npm run build` first: they consume the built packages. `test:examples` needs `DATABASE_URL` (a throwaway PostgreSQL database) |
| `npm run bench` | Runs the hot-path benchmarks and fails when one is more than 25 % slower than `benchmarks/baseline.json`. Not part of `npm test`. |

There is no code formatter: ESLint enforces the rules that matter, and adopting a formatter would rewrite every file. Follow the style of the file you are editing.

Mutation testing runs one package at a time (`npm run test:mutation -w @xonava/core`) and mutates in place, so do not run two mutation runs, or edit `src/`, in the same checkout at the same time. To measure one module without enforcing the gate, run `XONAVA_MUTATION_BREAK=0 npm run test:mutation -w @xonava/core -- --mutate "src/query/**/*.ts,!src/**/__tests__/**"`. Results are cached in the gitignored `.stryker-tmp/incremental.json` and the JSON report is `.stryker-tmp/reports/mutation.json`. If a run is killed, `git checkout -- src` removes any leftover mutation.

The `Nightly` workflow (started by hand; it has no schedule) does not run the whole-package command (it would outgrow GitHub's 6-hour job limit). It mutates each package in slices, one parallel job per slice, defined in `.github/mutation-slices.json` (core: domain, operation and execution, query/serialization/security/entity/events/workflow, the rest; adapters: http, drizzle-pg, drizzle-mysql and drizzle-d1, the rest) and measures only (`XONAVA_MUTATION_BREAK=0`), uploading each slice's `mutation.json` as an artifact. `node scripts/ci/mutationSlices.mjs` fails if a module under `src/` of either package is in no slice or in two, so add a new module to a slice when you create it.

Tests that depend on elapsed time scale their budgets and vitest timeouts by `XONAVA_TIMING_SCALE` (default 1, 4 under `--coverage`), so run tests on a loaded machine with `XONAVA_TIMING_SCALE=4`.

## Working on the packages

These rules apply to every change in this repository (they used to open the getting-started guide, which is now for application developers):

1. Run `npm run typecheck`, `npm run lint`, `npm run build` and `npm test` before you open a pull request.
2. Select capability imports from the public exports in [`docs/reference/package-exports.md`](docs/reference/package-exports.md). Never import private source paths, from code, tests or documentation.
3. Supply an adapter for external behavior instead of reaching into a provider.
4. For database work, configure real provider URLs and run the matching integration, conformance, race and crash suites (see [Database test suites](#database-test-suites)).
5. A capability stands alone: applications may start with one and add orchestration later, so no change may require unrelated capability initialization.

## Examples

`examples/hono-postgres` and `examples/cloudflare-d1` are npm workspaces that consume `packages/*` the way an installed application does, and [getting started](docs/guides/getting-started.md) quotes them. Keep them in step with the packages:

- A change to a public API that the examples use must update them in the same pull request. A guide block that no longer matches an example fails `npm run verify:examples`: change the example, then copy the code into the guide.
- Add a code block to the guide by marking a region in the example (`// --8<-- name` ... `// --8<-- end`) and putting `<!-- example: <file>#<name> -->` above the block.
- The examples are private (`@xonava-examples/*`), are listed in the changeset `ignore` and have no `build`, `test`, `typecheck` or `lint` script, only `:example` ones, so the workspace-wide commands skip them. They are not published and need no changeset.
- `src/authorization.ts`, `src/session.ts` and `src/completeTask.ts` must stay identical in both examples.

## Performance benchmarks

Hot-path benchmarks are vitest `bench` files: predicate evaluation, ABAC decisions, read-scope and query-budget compilation in `packages/core/src/__tests__/bench/`, SQL predicate and cursor compilation for every dialect in `packages/adapters/src/__tests__/bench/`, and a D1 (Miniflare) job claim in `packages/testing/bench/`. `npm run bench` runs them all and compares the median time of each benchmark with `benchmarks/baseline.json` (`scripts/verification/verifyBenchmarks.mjs`).

- The gate fails a benchmark more than 25 % slower than its baseline. A failing benchmark is measured once more and the faster median counts, so a noisy moment on a shared machine does not fail the gate.
- Baseline numbers depend on the machine. The baseline records its CPU and Node version, and `npm run bench` warns when they differ. On a different machine, or after an intentional performance change, run `npm run bench:update-baseline` (three runs, median of medians) and review the diff.
- Run benchmarks on an idle machine. `--threshold 0.4` loosens the gate for one run.

## Database test suites

The integration, conformance, race, and crash suites run against real databases. Use a disposable database for each. The fixtures create tables and delete rows, so do not point them at data you need.

PostgreSQL reads `FRAMEWORK_TEST_PG_URL`, falling back to `DATABASE_URL`:

```sh
export FRAMEWORK_TEST_PG_URL=postgres://user:password@localhost:5432/framework_test
npm run test:integration:pg
npm run test:conformance:pg
npm run test:race:pg
npm run test:crash:pg
```

MySQL reads `FRAMEWORK_TEST_MYSQL_URL`. The fixture creates the database named in the URL if it does not exist:

```sh
export FRAMEWORK_TEST_MYSQL_URL=mysql://user:password@localhost:3306/framework_test
npm run test:integration:mysql
npm run test:conformance:mysql
npm run test:race:mysql
npm run test:crash:mysql
```

Cloudflare D1 runs locally with Miniflare and needs no URL:

```sh
npm run test:integration:d1
npm run test:conformance:d1
npm run test:race:d1
npm run test:crash:d1
```

### When CI runs

- `CI` (lint, typecheck, build, unit tests, docs and D1 checks, and an `examples` job that builds, type-checks and tests both examples with a PostgreSQL service) runs on every pull request into `dev` or `main`. Each merge runs it once, on the pull request.
- The database suites (`Databases` workflow: PostgreSQL and MySQL integration, conformance, race and crash) run on pull requests into `main` and on manual dispatch, not on feature pull requests into `dev`. `Security` (gitleaks secret scan, Semgrep static analysis, and an `npm audit` of production dependencies) runs on every pull request into `dev` or `main`; the branch rules require it. Dependabot raises dependency alerts. For a change that touches database code, run the relevant integration tests locally with the commands above before opening the pull request.
- The gitleaks scan reads every branch's full history, so a secret-looking value in any pushed commit fails every
  pull request until it is resolved. Use low-entropy placeholders in code, tests and docs (pass demo tokens through
  shell variables in `curl` examples). A real secret must be rotated, not ignored. A finding that is reviewed and
  is not a secret, and that cannot be removed from history, is listed by fingerprint in `.gitleaksignore` with the
  reason, in its own pull request.
- `Nightly` (coverage, mutation slices, benchmarks, release-volume differentials) has no schedule: start it by hand before a release. `Release check` is manual only.
- Superseded runs on a pull request are cancelled when you push again; runs on `dev` and `main` are never cancelled.

## Soak testing

`npm run soak` runs the job, schedule and workflow dispatchers for `SOAK_MINUTES` (default 30) per database while worker processes are killed at random. It runs against D1 (local Miniflare) and, when `FRAMEWORK_TEST_PG_URL` and `FRAMEWORK_TEST_MYSQL_URL` are set, PostgreSQL and MySQL, one after the other. A database whose URL is not set is reported as not run. The soak is not part of `npm test`.

Each run gets a private database (a D1 instance, a `soak_*` PostgreSQL schema or a `framework_soak_*` MySQL database), so it can share a server with other suites. It starts `SOAK_WORKERS` worker processes (default 3) that dispatch jobs, materialize schedules and advance workflows with a 4 s lease and a clock offset by up to +-300 ms. The test process keeps adding jobs, workflow instances and signals, and every few seconds kills one worker (sometimes all but one) with `SIGKILL` and starts a replacement. After the load it stops the chaos, drains the system and checks, exactly:

- no job, partition or workflow instance is executed twice concurrently, and no attempt starts twice;
- every job reaches a terminal status, and attempts, handler runs, statuses and terminal history rows agree;
- no schedule occurrence is lost or duplicated: each schedule has exactly the minute occurrences from its first one up to the one before its `next_run_at`;
- every workflow instance reaches a terminal status, workflow signals are consumed at most once (a receipt resumes exactly one wait), and none is lost.

Any violation fails the run. Evidence is written to `artifacts/framework-conformance/<run>/soak/<adapter>-soak.json` with the counts (jobs, kills, terminal statuses, occurrences, signals) and durations; local runs are git-ignored. On D1 the database lives in the test process and the workers reach it over HTTP, as Workers reach the real service, because two processes cannot open one D1 database file.

| Variable | Default | Meaning |
| --- | --- | --- |
| `SOAK_MINUTES` | `30` | Load duration per database (use `1` or `2` while developing). |
| `SOAK_ADAPTERS` | all configured | Comma list of `d1`, `pg`, `mysql`. Naming an adapter whose URL is missing is an error. |
| `SOAK_WORKERS` | `3` | Worker processes. |
| `SOAK_SEED` | random | Seed for the workload and the kill schedule (printed in the evidence). |
| `SOAK_LEASE_MS`, `SOAK_SKEW_MS` | `4000`, `300` | Lease length and the clock offset bound (at most a quarter of the lease). |
| `SOAK_KILL_MIN_MS`, `SOAK_KILL_MAX_MS` | `3000`, `9000` | Interval between kills. |
| `SOAK_SCHEDULES` | `6` | Every-minute schedules. |
| `SOAK_SLOW_FACTOR` | `0.7` | How long "slow" jobs work, as a multiple of the lease. They outlast several heartbeats and must stay below 1: the job timeout equals the lease, so a longer job is timed out and dead-lettered by design. |
| `SOAK_JOB_INTERVAL_MIN_MS`, `SOAK_JOB_INTERVAL_MAX_MS` | `300`, `1300` | Gap between enqueued jobs (about 1.2 jobs/s). |
| `SOAK_DRAIN_TIMEOUT_MS` | `180000` | How long the drain may take before the run fails. |

The defaults are chosen so the workers keep up with the producer on a shared four-core machine (the not-terminal backlog stays in the single digits to low tens); a drain that times out with pending jobs means the load was too high for the machine, so the run fails and the evidence records the backlog samples and the stuck jobs' lease rows. Unit tests in `packages/testing/tests/soakInvariants.test.ts` prove that every invariant checker reports a synthetic violation.

The soak is a quality gate for `1.0.0`. It is an optional step of `npm run verify:release`: set `FRAMEWORK_RELEASE_SOAK=1` to run the full 30-minute soak on all three databases (about 1.5 hours) before the release summary is written; without it the release prints that the soak was skipped.

## Release gate

`npm run verify:release` is the full release check. Maintainers run it before a release. It requires both `FRAMEWORK_TEST_PG_URL` and `FRAMEWORK_TEST_MYSQL_URL`. It runs the fast checks (`npm run verify`), the suites for all three database providers, the differential suites at release volume, and the crash suites with 20 repetitions. It takes a long time and should run against dedicated databases.

It writes a summary to `.release-check/<run-id>/` and the suites' raw records to `artifacts/framework-conformance/<run-id>/`. Both are git-ignored; keep them with the release (see [release evidence](docs/governance.md#release-evidence)).

The manual `Release check` workflow runs the same check as parallel jobs, one per database, followed by a `summary` job that validates all three databases' evidence; see [How releases are checked](docs/guides/release-checks.md#running-the-release-check-in-parallel).

## Branches

- `main` holds released, certified code. It only receives merges from `dev`.
- `dev` is the integration branch. Every change lands here first through a pull request.
- Work happens on short-lived branches cut from `dev`, named `<type>/<short-description>` in kebab case:
  `feat/` (new capability), `fix/` (bug fix), `docs/`, `test/`, `refactor/`, `perf/`, `chore/` (tooling,
  dependencies, repository housekeeping), and `release/<version>` when preparing a release. Example:
  `fix/mysql-schedule-retire`.
- External contributors fork the repository, create the working branch in their fork from `dev`, and open
  the pull request against `xonava/xonava`'s `dev` branch.
- Working branches are deleted automatically when their pull request merges.
- When `dev` is complete and passes the release gate above, a maintainer opens a pull request from `dev` to
  `main`.

Branch protection:

| Branch | Rules |
| --- | --- |
| `main` | Changes only through a pull request; no force pushes; cannot be deleted |
| `dev` | No force pushes; cannot be deleted |

## Pull requests

- Target `dev`, not `main`. Only `dev` merges into `main`.
- Public behavior changes need tests and applicable conformance coverage.
- Normative behavior belongs in [`docs/spec`](docs/spec/README.md), not only in code comments.
- Changes to public import paths need an API and version decision. See [compatibility and versioning](docs/governance.md#compatibility-and-versioning).
- Run `npm run verify:docs` after changing documentation.

## Versioning and releases

The versioning policy is in [governance](docs/governance.md#versioning). Versions and the changelog are
managed with [Changesets](https://github.com/changesets/changesets).

**In a pull request.** If the change affects users of a published package, run `npm run changeset`, pick the
affected packages and the bump, and write a one- or two-sentence summary for the changelog. Commit the
generated file under `.changeset/`. While the version is `0.x`, choose `minor` for a breaking change and
start the summary with `**Breaking:**`; choose `patch` for everything else. Never choose `major` during
`0.x`. Changes that do not affect package users (tests, internal docs, tooling) need no changeset. Do not
edit package versions or `CHANGELOG.md` by hand.

**Cutting a release** (maintainers):

1. On a `release/<version>` branch from `dev`, run `npm run release:version`. It consumes the changesets,
   bumps all three packages to the same version, writes the `CHANGELOG.md` entry, and refreshes the lockfile.
2. Run `npm run verify:release` (or the manual `Release check` workflow).
3. Open the pull request into `dev`, then merge `dev` into `main`.
4. From `main`, run the manual `Publish` workflow (`.github/workflows/publish.yml`) with the `dist_tag` you want
   (`latest`, or `next` for a prerelease). It reruns the release check, publishes the three packages to GitHub
   Packages, and pushes the tag `v<version>`. The packages are never published to npmjs.org; see
   [publishing](docs/guides/release-checks.md#publishing).

## Security

Do not report vulnerabilities in public issues. Follow the [security policy](SECURITY.md).
