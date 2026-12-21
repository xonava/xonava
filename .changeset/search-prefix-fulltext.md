---
"@xonava/core": minor
"@xonava/adapters": minor
---

List search no longer scans the table by default, and full-text search is served by a `SearchPort`.

**Breaking:** the default search mode changes from substring (`%term%`) to prefix (`term%`), which an index can serve. Restore the old behaviour with `searchStrategy: { kind: "contains" }`. A search text must now be at least `queryLimits.minSearchChars` characters (default 2), and one search fans out over at most `queryLimits.maxSearchableColumns` columns (default 3): an entity that declares more `searchableColumns` fails at startup with a `Fix:` message, unless it raises the limit or uses full text.

`searchStrategy: { kind: "fullText", portKey }` is now served by the list through the `SearchPort` passed to `CRUD()` as `searchPorts`; it fails at startup when the port is missing, mismatched or may return more keys than `maxInValues`. The port names matching keys only, and the list reads those rows under the same tenant, ABAC and caller filters as before, so search and filter denials are unchanged. `@xonava/adapters/drizzle-pg`, `drizzle-mysql` and `drizzle-d1` export `create{Pg,MySql,D1}FullTextSearchPort`, `*FullTextIndexSql` (a GIN `tsvector` index, a `FULLTEXT` index, an FTS5 table with its triggers) and `*PrefixSearchIndexSql`. D1 refuses with a `Fix:` message when FTS5 or its table is missing and never scans. On D1 a prefix match is now a range over the column, so an index on it serves it. The OpenAPI `search` description names the mode. No migration.
