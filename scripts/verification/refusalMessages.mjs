/**
 * Refusal-message rule: every refusal a developer meets (a thrown framework error about configuration, definition,
 * capability, effect, workflow or CLI/client misuse) names WHAT was refused, WHY, and the CHANGE that fixes it.
 *
 * Convention: `<what was refused and why>. Fix: <the change>.` A single-sentence requirement ("X must be Y") also
 * qualifies: it names the subject and the change in one clause. The text after `Fix:` is exposed as
 * `FrameworkCoreError.remedy`. This module scans every `new <ErrorClass>(...)` in package sources with the TypeScript
 * parser and reports sites that break the rule. Runtime outcomes for end users (forbidden, not found, conflict, ...)
 * keep fixed safe messages and are not refusals in this sense; they are listed in `OUTCOME_CLASSES`.
 */
import { readFile, readdir } from "node:fs/promises"
import { join, relative } from "node:path"
import ts from "typescript"

/** Errors a developer or operator fixes by changing code, configuration or a call: the rule applies in full. */
export const REFUSAL_CLASSES = new Set([
  "UnsafeQueryError", "ShapeFileError",
  "ConfigurationError", "ReadConsistencyUnprovableError", "InvalidPolicyConfigurationError", "UnsupportedCapabilityError",
  "RuntimeCapabilityError", "TenantScopeViolationError", "TransactionUnavailableError", "AuditSinkMissingError", "AuditActorMissingError",
  "OutboxSinkMissingError", "UntypedEffectError", "EffectNotDeferrableError", "WorkflowDefinitionError", "WorkflowVersionError",
  "WorkflowChildError", "PolicyValidationError", "DurableExecutionAuthorityError", "CrudClientMisuseError", "UsageError",
  "D1BatchLimitExceededError", "OpenApiMismatchError",
])

/**
 * Errors that report a runtime outcome of a request, claim or job (including bad end-user input). Their messages are
 * fixed or data-free for safety (no existence, tenant or row leaks), so the rule does not apply to them.
 */
export const OUTCOME_CLASSES = new Set([
  "FrameworkCoreError", "SqlLexError", "LegalHoldError", "SubjectKeyDestroyedError", "WebhookTransportError", "CapabilityError", "Error", "TypeError", "RangeError", "RequiredHeaderMissingError", "IdempotencyKeyNotAllowedError", "PreconditionRequiredError",
  "TimeoutError", "CancelledError", "UnavailableError", "ForbiddenError", "UnauthorizedError", "ConflictError", "StaleClaimError",
  "RetryablePersistenceError", "TransactionRolledBackError", "NotFoundError", "ValidationError", "BusinessRuleError", "PublicBusinessError",
  "RateLimitError", "QuotaExceededError", "PersistenceError", "OptimisticConcurrencyError", "ImmutableFieldViolationError", "OperationContextInactiveError",
  "EffectRegistrationClosedError", "EffectCollectorDisposedError", "EffectCollectorDrainedError", "AggregateInvariantError", "SchemaValidationError",
  "FencedOutError", "WorkflowLeaseLostError", "WorkflowStateError", "ScheduleLeaseLostError", "JobDefinitionUnavailableError", "RetryableJobError",
  "PermanentJobError", "JobScopeMismatchError", "CancelledJobError", "MalformedJobPayloadError", "InvalidJobPayloadError", "CorruptJobMetadataError",
  "JobIdempotencyConflictError", "CanonicalJsonError", "ThreadJobError", "JobCapacityError", "CacheAdapterError", "CacheOverloadError", "OperationCommittedEffectError",
  "ReadModelCancelledError", "ReadModelDeadlineExceededError", "InvalidJsonError", "RequestBodyTooLargeError", "UnsupportedMediaTypeError",
  "RequestBodyNotAcceptedError", "IdempotencyPayloadTooLargeError", "CrudClientTransportError", "StaleCursorError", "ParseError", "GeneralError",
  "InvalidContextError", "TypeMismatchError", "FlagNotFoundError", "BulkFileError", "BulkJobError", "BulkSourceChangedError",
])

const SECRET_WORDS = /tenant|secret|token|password|credential|authorization|cookie|apikey/i
/** Interpolations that look sensitive but are configuration names (a column or constant), never request data. */
const NAME_ONLY = /^(?:String\()?(?:[\w.]*\.)?(?:tenantField|TENANT_CACHE_TAG_PREFIX)\)?$/
const FIX = /\bFix: (\S+(?:\s+\S+)+)/
/** A single-sentence requirement ("X must be Y", "X requires Y") already names the subject and the change. */
const REQUIREMENT = /\b(must|must not|requires?|needs?|expects?|(?:is|are) required)\b/i
export const MIN_CONTEXT_WORDS = 4
export const MIN_REQUIREMENT_WORDS = 4

export async function sourceFiles(root, packages = ["core", "adapters", "testing"]) {
  const out = []
  async function walk(dir) {
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      if (entry.name === "node_modules" || entry.name === "dist" || entry.name === "__tests__") continue
      const path = join(dir, entry.name)
      if (entry.isDirectory()) await walk(path)
      else if (/\.ts$/.test(entry.name) && !/\.test\.ts$/.test(entry.name) && !entry.name.endsWith(".d.ts")) out.push(path)
    }
  }
  for (const pkg of packages) await walk(join(root, "packages", pkg, "src")).catch(() => {})
  return out.sort()
}

/**
 * Classes whose constructor composes the message itself: their `super(...)` call is the site that is checked, and
 * `new` expressions of them are not (their first argument is data, not a message).
 */
/** Classes whose message is not the first constructor argument. */
export const MESSAGE_ARG = new Map([["DurableExecutionAuthorityError", 1]])

export const COMPOSED_CLASSES = new Set(["ReadConsistencyUnprovableError", "D1BatchLimitExceededError", "OpenApiMismatchError"])

/** String values of a constant record (`const X = Object.freeze({...})`), or null when `node` is not one. */
function recordValues(node, constants) {
  if (!ts.isIdentifier(node) || !constants.has(node.text)) return null
  let init = constants.get(node.text)
  if (ts.isCallExpression(init) && init.arguments.length === 1) init = init.arguments[0]
  if (ts.isAsExpression(init)) init = init.expression
  if (!ts.isObjectLiteralExpression(init)) return null
  const values = []
  for (const property of init.properties) {
    if (!ts.isPropertyAssignment(property) || !(ts.isStringLiteral(property.initializer) || ts.isNoSubstitutionTemplateLiteral(property.initializer))) return null
    values.push(property.initializer.text)
  }
  return values.length > 0 ? values : null
}

/** Marks a message that forwards another error's text (`error.message`): the inner message carries the rule, so it is not re-checked. */
export const FORWARDED = "\u0000forwarded"

/** Static text of a message expression: literal parts joined, `${...}` shown as `…`; null when it cannot be resolved. */
function resolve(node, constants, interpolations) {
  if (node === undefined) return []
  if (ts.isParenthesizedExpression(node) || ts.isAsExpression(node) || ts.isNonNullExpression(node)) return resolve(node.expression, constants, interpolations)
  if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) return [node.text]
  if (ts.isPropertyAccessExpression(node) && node.name.text === "message" && ts.isIdentifier(node.expression)) return [FORWARDED]
  if (ts.isTemplateExpression(node)) {
    let texts = [node.head.text]
    for (const span of node.templateSpans) {
      const expression = span.expression
      // An interpolation that picks from a constant record of messages (`REMEDY[reason]`) is checked branch by branch.
      const branches = ts.isElementAccessExpression(expression) ? recordValues(expression.expression, constants) : null
      if (branches === null) interpolations.push(expression.getText())
      const tail = span.literal.text
      texts = texts.flatMap((t) => (branches ?? ["…"]).map((b) => `${t}${b}${tail}`))
    }
    return texts
  }
  if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.PlusToken) {
    const left = resolve(node.left, constants, interpolations)
    const right = resolve(node.right, constants, interpolations)
    if (left === null || right === null) return null
    return left.flatMap((l) => right.map((r) => l + r))
  }
  if (ts.isConditionalExpression(node)) {
    const a = resolve(node.whenTrue, constants, interpolations)
    const b = resolve(node.whenFalse, constants, interpolations)
    return a === null || b === null ? null : [...a, ...b]
  }
  // A call to a same-file helper that builds the message: every returned expression is checked.
  if (ts.isCallExpression(node) && ts.isIdentifier(node.expression) && constants.has(`${node.expression.text}()`)) {
    const returns = constants.get(`${node.expression.text}()`)
    const all = returns.map((expression) => resolve(expression, constants, interpolations))
    return all.some((r) => r === null) ? null : all.flat()
  }
  if (ts.isIdentifier(node) && constants.has(node.text)) return resolve(constants.get(node.text), constants, interpolations)
  return null
}

/** Every `new <Class>(...)` of a known error class in `files`: { file, line, className, messages, dynamic, interpolations, source }. */
export async function scanSites(root, files) {
  const sites = []
  for (const file of files) {
    const text = await readFile(file, "utf8")
    const sf = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true)
    const constants = new Map()
    sf.forEachChild((n) => {
      if (ts.isFunctionDeclaration(n) && n.name && n.body) {
        const returns = []
        const collect = (c) => { if (ts.isReturnStatement(c) && c.expression) returns.push(c.expression); if (!ts.isFunctionLike(c) || c === n) ts.forEachChild(c, collect) }
        collect(n)
        if (returns.length > 0) constants.set(`${n.name.text}()`, returns)
      }
      if (ts.isVariableStatement(n) && (n.declarationList.flags & ts.NodeFlags.Const) !== 0)
        for (const d of n.declarationList.declarations) if (ts.isIdentifier(d.name) && d.initializer) constants.set(d.name.text, d.initializer)
    })
    // A same-file helper that throws its parameter as the message (`function fail(message) { throw new X(message) }`) is a
    // wrapper: its call sites are the sites that are checked, and the `new` inside it is not.
    const wrappers = new Map()
    const wrapped = new Set()
    const findWrappers = (node) => {
      if (ts.isFunctionDeclaration(node) && node.name && node.body) {
        const params = node.parameters.map((p) => (ts.isIdentifier(p.name) ? p.name.text : null))
        const look = (c) => {
          if (ts.isNewExpression(c) && ts.isIdentifier(c.expression) && /Error$/.test(c.expression.text) && !COMPOSED_CLASSES.has(c.expression.text)) {
            const arg = c.arguments?.[MESSAGE_ARG.get(c.expression.text) ?? 0]
            const index = arg !== undefined && ts.isIdentifier(arg) ? params.indexOf(arg.text) : -1
            if (index >= 0) { wrappers.set(node.name.text, { className: c.expression.text, index }); wrapped.add(c) }
          }
          ts.forEachChild(c, look)
        }
        look(node.body)
      }
      ts.forEachChild(node, findWrappers)
    }
    findWrappers(sf)
    const visit = (node, owner) => {
      if (ts.isClassDeclaration(node) && node.name) owner = node.name.text
      if (ts.isCallExpression(node) && ts.isIdentifier(node.expression) && wrappers.has(node.expression.text)) {
        const { className, index } = wrappers.get(node.expression.text)
        const interpolations = []
        const arg = node.arguments[index]
        const messages = arg === undefined ? [] : resolve(arg, constants, interpolations)
        sites.push({
          file: relative(root, file), line: sf.getLineAndCharacterOfPosition(node.getStart()).line + 1, className,
          messages, dynamic: arg !== undefined && messages === null, noMessage: arg === undefined, interpolations,
          source: arg === undefined ? "" : arg.getText().replace(/\s+/g, " ").slice(0, 160),
        })
      }
      const composing = ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.SuperKeyword && owner !== undefined && COMPOSED_CLASSES.has(owner)
      if ((ts.isNewExpression(node) && !wrapped.has(node) && ts.isIdentifier(node.expression) && !COMPOSED_CLASSES.has(node.expression.text)) || composing) {
        const className = composing ? owner : node.expression.text
        if (/Error$/.test(className)) {
          const interpolations = []
          const arg = node.arguments?.[MESSAGE_ARG.get(className) ?? 0]
          const messages = arg === undefined ? [] : resolve(arg, constants, interpolations)
          sites.push({
            file: relative(root, file), line: sf.getLineAndCharacterOfPosition(node.getStart()).line + 1, className,
            messages, dynamic: arg !== undefined && messages === null, noMessage: arg === undefined, interpolations,
            source: arg === undefined ? "" : arg.getText().replace(/\s+/g, " ").slice(0, 160),
          })
        }
      }
      ts.forEachChild(node, (child) => visit(child, owner))
    }
    visit(sf, undefined)
  }
  return sites
}

/** Classes that extend a framework error anywhere in the sources, so a new class must be classified. */
export async function declaredErrorClasses(files) {
  const out = new Set()
  for (const file of files) {
    const sf = ts.createSourceFile(file, await readFile(file, "utf8"), ts.ScriptTarget.Latest, true)
    const visit = (n) => {
      if (ts.isClassDeclaration(n) && n.name && /Error$/.test(n.name.text)) out.add(n.name.text)
      ts.forEachChild(n, visit)
    }
    visit(sf)
  }
  return out
}

/** Why a message breaks the rule, or null when it follows it. */
export function messageProblem(message) {
  const fix = FIX.exec(message)
  if (fix === null) {
    if (REQUIREMENT.test(message) && message.trim().split(/\s+/).length >= MIN_REQUIREMENT_WORDS) return null
    return "names no change: add `Fix: <change>` after what was refused and why, or state the requirement (\"X must be ...\", \"X requires ...\")"
  }
  const before = message.slice(0, fix.index).trim().split(/\s+/).filter(Boolean)
  if (before.length < MIN_CONTEXT_WORDS) return `names too little before \`Fix:\` (need what was refused and why, at least ${MIN_CONTEXT_WORDS} words)`
  return null
}

/** Violations in `sites`: unclassified classes, refusals without what/why/fix, and interpolations that could leak. */
export function violations(sites, declared) {
  const out = []
  for (const name of declared) if (!REFUSAL_CLASSES.has(name) && !OUTCOME_CLASSES.has(name)) out.push({ key: `class|${name}`, text: `error class ${name} is classified neither as a refusal nor as an outcome; add it to REFUSAL_CLASSES or OUTCOME_CLASSES in scripts/verification/refusalMessages.mjs` })
  for (const s of sites) {
    if (!REFUSAL_CLASSES.has(s.className)) continue
    const where = `${s.file}:${s.line}`
    for (const e of s.interpolations) if (SECRET_WORDS.test(e) && !NAME_ONLY.test(e.trim())) out.push({ key: null, text: `${where} ${s.className} interpolates \`${e}\`; messages must not carry secrets, tokens or tenant identifiers` })
    if (s.noMessage) out.push({ key: `${s.file}|${s.className}|<default message>`, text: `${where} ${s.className} is thrown with its default message; pass a message with what, why and \`Fix:\`` })
    else if (s.dynamic) out.push({ key: `${s.file}|${s.className}|<dynamic> ${s.source}`, text: `${where} ${s.className} message is not statically resolvable (${s.source}); build it from a literal with \`Fix:\` or pass an already compliant constant` })
    else for (const m of new Set(s.messages)) {
      if (m === FORWARDED) continue
      const problem = messageProblem(m)
      if (problem !== null) out.push({ key: `${s.file}|${s.className}|${m}`, text: `${where} ${s.className} "${m}" ${problem}` })
    }
  }
  return out
}
