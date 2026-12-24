# Query monitoring

## Scope and requirements

A query monitor observes the statements of a database driver. It is opt-in, and it MUST NOT change what the driver does: results, errors
(the same object), transaction boundaries, batch atomicity, connection release and streaming MUST be those of the unwrapped driver, and a
failure of the monitor or of its callbacks MUST NOT reach the caller.

A record MUST hold no value of a statement: not a parameter, not a literal in the text, not a comment, not a driver message. A statement
whose text cannot be tokenised without doubt MUST be recorded as `unparsable`. Records are keyed by dialect, scope (HTTP route pattern,
operation key, job type or `unattributed`) and shape, and MUST be bounded; what exceeds the bound is counted. A scope key MUST NOT contain
a value of a request.

The exported shape file has `format` `xonava.query-shapes` and `version` 1. A reader MUST treat it as untrusted input and MUST refuse the
whole file for an unknown version or for any entry that is not one plannable shape. Planning MUST NOT execute a statement, and advice
MUST NOT change a schema.

The reference implementation is `@xonava/adapters/query-monitor` ([guide](../guides/find-slow-queries.md)); the scope hook is
`RunWithin` in `@xonava/core/execution`.
