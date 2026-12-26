# Canonical documentation

This directory is the single active documentation set.

| Area | Type | Responsibility |
|---|---|---|
| [`spec/`](spec/README.md) | Normative | Language-neutral observable semantics and conformance requirements |
| [`architecture.md`](architecture.md) | Non-normative authority | Current package/dependency/execution architecture |
| [`typescript/`](typescript/README.md) | Reference profile | Exact TypeScript API and implementation mapping |
| [`guides/`](guides/getting-started.md) | Guidance | Task-oriented usage and adapter authoring; installing the packages is in [`guides/installing.md`](guides/installing.md); runnable applications are in [`../examples/`](../examples/README.md) |
| [`reference/`](reference/package-exports.md) | Current reference | Public exports, capability catalog, errors, [CLI](reference/cli.md), [performance settings](reference/performance-settings.md) |
| [`governance.md`](governance.md) | Policy | Compatibility, versioning, evidence retention, approvals |

When prose disagrees with executable behavior, treat it as a defect to reconcile. Normative semantics live only in `docs/spec`; TypeScript syntax does not define the language-neutral contract.

## Project documents

- [Known limitations](KNOWN-LIMITATIONS.md): current limits of the framework
- [Choose your level](guides/choose-your-level.md): the whole framework in one call, one endpoint, or one domain
- [Use one domain on its own](guides/use-one-domain.md): rate limit, cache, rules and the others without the rest of the framework
- [Use one domain with a database](guides/use-one-domain-with-a-database.md): audit, outbox, jobs, workflows, webhooks, API keys and the others, one complete program for each
- [Permissions on their own](guides/permissions-on-their-own.md): `@xonava/core/abac` in any program
- [Custom endpoints](guides/custom-endpoints.md): your own read and write routes, with the permission, field-rule, cache and live handling of `CRUD()`
- [Several roles and branches per user](guides/several-roles-and-branches.md): one policy per branch and role
- [Activate the audit chain](guides/activate-the-audit-chain.md): keys, activation, linking, anchors and retention
- [Upgrading](guides/upgrading.md): the schema migrations to apply, deployment order, and the breaking-change notes for each version
- [Find slow and repeated queries](guides/find-slow-queries.md): per-route statement statistics and index advice
- [Access through related rows](guides/access-through-related-rows.md): "only the appointments you are assigned to", through a link table
- [libSQL](guides/libsql.md): the D1 stores on a libSQL file or server
- [Live updates](guides/live-updates.md): tell connected clients that something changed, on Node and Cloudflare
- [Business calendar](guides/business-calendar.md): business days, working hours and deadlines in any time zone
- [Quotas](guides/quotas.md): how much a tenant or subject may use in a period, on its own or in your own code
- [Notifications](guides/notifications.md): an inbox per person, preferences, and email or push through your own channel
- [Roadmap](ROADMAP.md): what shipped by release, the pace, and what comes next (0.13 and beyond)
- [Changelog](../CHANGELOG.md): notable changes by release
- [Contributing](../CONTRIBUTING.md): setup, build, test, and verification commands
- [Contributor architecture rules](architecture.md#contributor-rules): where code belongs and what it must not import
- [Security policy](../SECURITY.md): how to report a vulnerability privately
