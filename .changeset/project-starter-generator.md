---
"@xonava/adapters": minor
---

Project starter and entity generator (0.10, workstream 4b). Both are new commands of the `xonava` CLI; nothing existing changes.

- `xonava init <dir> [--database pg|mysql|d1] [--dry-run] [--json]` writes a small working project: one entity with an ownership policy, one migration, one test, a README with the commands to run, a `.env.example` with placeholders only, and the `@xonava` packages pinned to the installed version. The files are the `hono-postgres`, `hono-mysql` and `cloudflare-d1` examples, so the project and the examples are one source. Hono is the only HTTP framework. Nothing is installed or fetched.
- `xonava generate entity <name> --field name:type ... [--dir <project>] [--dry-run] [--json]` writes an entity module with a default-deny ABAC policy, its table, a migration and a test into an existing project made by `init`, and prints the lines to wire by hand. Field types are `string`, `integer` and `boolean`.
- Both never overwrite a file: any conflict, path that leaves the project, or symbolic link on the way refuses the whole plan and writes nothing (exit 5). Names are checked against SQL and TypeScript reserved words.
