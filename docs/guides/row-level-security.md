# PostgreSQL row-level security

A second line of defence, opt-in, PostgreSQL only. If a query skips the repository or forgets a filter, the database still
returns nothing it should not and refuses the write. ABAC in the application stays the authority. MySQL and D1 refuse the
option with a `Fix:`, because they have no row-level security.

## Set it up

Use separate roles. None may be a superuser or have `BYPASSRLS`.

| Role | Used by | Under the policies |
| --- | --- | --- |
| Owner | migrations of your schema, and applying the generated SQL | yes (`FORCE`), so it reads no rows |
| Application | the server, and every worker that acts for a caller | yes |
| Maintenance (optional) | data backfills, system jobs, support tools that must see every tenant | no |

```ts
const rowSecurity = definePgRowSecurity({
  appRole: "app",
  maintenanceRole: "app_maintenance",
  signingKey: await secrets.resolveText("rls-signing-key"), // at least 32 bytes
  tables: [{
    entity: invoiceEntity, // the registered descriptor: its field list is needed
    table: invoices,
    columnMap: { id: invoices.id, tenantId: invoices.tenantId, ownerId: invoices.ownerId },
    catalog: invoiceAbacCatalog,
    actions: { select: "read", insert: "create", update: "update", delete: "delete" },
  }],
})

const persistence = createDrizzlePersistenceProvider({
  db,
  registry,
  rowSecurity: rowSecurity.session(async () => ({ scope, bundles: [bundle] })), // of the current request
})
```

`session` is called for each transaction and must return the trusted scope and the verified bundles of the caller: the same
ones the request authorized with. A forged or copied bundle, a bundle of another tenant and bundles of two callers are refused.

Generate the SQL, review it and apply it as the owner, then install the key once:

```sh
xonava --config ops.ts rls sql > rls.sql
psql "$OWNER_URL" -v ON_ERROR_STOP=1 -f rls.sql
```

```ts
await rowSecurity.installSigningKey(ownerPool) // and again after you rotate the key
```

The CLI needs `rowSecurity: pgRowSecurityProject({ rowSecurity, policies, db })` in the project part of its config, where
`policies` returns every policy stored now and `db` is a connection that uses the application role. `rls diff` exits 9 when the
database differs, and `doctor` checks the roles, that row security is enabled and forced, the key and the drift. Run one of
them in your deployment pipeline and after policy changes.

## What the database checks

Each command (select, insert, update, delete) gets its own policy from the action you named. A command without an action is
closed. The tenant column, when the entity has one, must equal the tenant of the context. `USING` decides which rows a command
sees, and `WITH CHECK` what it may write, so moving a row out of your own scope is refused (`ForbiddenError`).

The conditions are compiled by the same compiler the repository uses, from the same normalised form, so `NULL` handling,
collation, casts and timestamps agree. A policy that cannot be expressed exactly is refused at generation with a `Fix:`, for
example a user attribute compared with a number column, a field with a durable codec, or an encrypted field. It is never weakened.

The database is stricter than the application in these cases:

- `UPDATE` and `DELETE` also need the row to be visible to `select`, and so does the new row of an update.
- An insert that returns the row needs the new row to be visible to `select`.
- An omitted nullable column is `NULL` in the database. A condition that the application cannot decide on an absent field may
  be decided differently on the stored row.
- Owner bypass of the CRUD handlers and anonymous public reads have no database form: those rows are refused. Do not enable it
  on tables that rely on them, or add a policy that says the same.

Field permissions are not enforced by the database.

## Policies that change between migrations

A generated database policy cannot read your policy table safely or use an index if it interprets rules at run time. So the SQL
is generated from policy *templates* (effect, priority, conditions and the columns they read), and each template has a
fingerprint. Every transaction sends the fingerprints of the policies the application holds now.

- A new or edited policy has a fingerprint the database does not know. **Every row of that table and command is refused** until
  the SQL is generated and applied again. `onStale` reports it (by default a process warning, `XonavaRowSecurityStale`).
- A removed, disabled or reassigned policy is simply not sent, and takes effect at once.

So a stale database never grants more than the application, and the refusal is reported. If policies are edited at run time,
make applying the generated SQL part of publishing them.

User attributes (`user.id`, `user.branchId`, ...) are read from the context, not written into the SQL, so one script serves
every caller. Only five attributes exist (`user.id`, `user.roleId`, `user.branchId`, `user.departmentId`, `user.tenantId`), and only text, varchar and uuid columns compare with them.

## The context, and what it does not stop

The context is set with `set_config(..., true)` inside a transaction, so it ends with the transaction and a pooled connection
cannot carry it to the next caller. A call outside a transaction is wrapped in one. No context, or an empty, malformed or
wrongly signed one, means no rows and no writes.

SQL that runs as the application role can call `set_config` itself. That is why the context is signed: HMAC-SHA-256 over the
backend and the transaction start time, with a key the application holds and the application role cannot read. So SQL injection
cannot forge a context or replay one in another transaction. It does **not** stop:

- code execution in the application process, which has the key;
- injected SQL inside a transaction that already has a context: it can do what that caller may do;
- a role with more rights (owner changes to the policies, superuser, `BYPASSRLS`).

## Jobs, admin commands, migrations and the outbox relay

A job handler that acts for a user resolves that user's scope and bundles and uses the secured provider. Work that must see
every tenant (backfills, retention of your own tables) uses a second provider on the maintenance role without `rowSecurity`.
The framework's own tables (jobs, outbox, audit, idempotency) get no policies, so grant the roles the access they need today.
Relays and the CLI's admin commands work as before.

A connection used without the provider (your own Drizzle queries, `getDrizzleSession` outside a transaction) has no context
and sees nothing. For your own queries, run them inside `rowSecurity.transaction(db, claims, async (tx) => ...)`. The search
ports are used the same way.

## Keep it closed

- Views need `security_invoker = true`; materialized views do not apply row security at all.
- Grant the application role nothing on partitions or child tables, and no `TRUNCATE`, `REFERENCES` or `TRIGGER`.
- Unique and foreign-key checks see all rows, so their errors can tell that a value exists.
- Sequences of `serial` columns need `USAGE`.
- Temporal history, audit, outbox, idempotency and job tables hold copies of row data and are not protected.
- Keep `lc_messages` in English, or a refusal is reported as a persistence error instead of forbidden.
- One definition per database: applying a second one refuses the first one's rows.

`doctor` reports the first two and the privileges, and any policy on a generated table that the framework did not write.

## Cost

On PostgreSQL 16 with 100,000 rows, one caller admitted to 100 of them, medians of 100 calls on a shared development machine
(`npm run test:scale:pg`, file `pg.rls.scale.test.ts`):

| Operation | Without | With |
| --- | --- | --- |
| Point read | 0.8 ms | 5.1 ms |
| Cursor page, first and next | 3.6 ms | 11.2 ms |
| Offset page with exact count | 1.8 ms | 7.0 ms |
| Read that forgot the owner filter | 2.9 ms | 4.1 ms |
| Update with optimistic concurrency | 1.4 ms | 11.1 ms |
| Full-text search | 0.9 ms | 4.0 ms |

Most of the difference is the transaction and the context around each call outside one (five round trips instead of one), plus
the signature check in the database. Group calls with `runInTransaction` to pay it once. Every plan used an index.

PostgreSQL only uses an index for a condition of your query when its operator is leakproof. Equality and ordering on text,
numbers, uuids and timestamps are. Full-text match and `LIKE` are not, so under row security their indexes are not used: the
database reads the rows the policies admit and filters them. That is cheap with narrow policies and slow when a caller may read
a whole large tenant. Measure your own search before enabling it there.
