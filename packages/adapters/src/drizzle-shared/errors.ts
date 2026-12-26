import { BusinessRuleError, ConflictError, FrameworkCoreError, PersistenceError, RetryablePersistenceError, TimeoutError, ValidationError, type PersistenceFailureClassification,ForbiddenError} from "@xonava/core/domain"
import { missingDomainError } from "./missingDomain"
import { isMySqlDeadlock } from "../drizzle-mysql/mysqlUtils"
export type DrizzleDialect="postgresql"|"d1"|"mysql"
const MAX_CAUSE_DEPTH=6
/** Yields the error and each object in its `cause` chain (bounded). */
function* causeChain(error:unknown):Generator<Record<string,unknown>>{let current=error;for(let depth=0;depth<MAX_CAUSE_DEPTH&&current&&typeof current==="object";depth++){yield current as Record<string,unknown>;current=(current as Record<string,unknown>).cause}}
function machineCode(error:unknown):string|number|undefined{for(const current of causeChain(error)){const code=current.code??current.errno;if(typeof code==="string"||typeof code==="number")return code}return undefined}
/** Provider messages along the cause chain. Used only for classification, never copied into framework errors. */
function providerMessages(error:unknown):string[]{const messages:string[]=[];for(const current of causeChain(error))if(typeof current.message==="string")messages.push(current.message);return messages}
const D1_ERROR_TOKEN=/D1_ERROR\b/i
const RESET_WORD=/\breset\b/i
const LINE_TERMINATORS=/[\n\r\u2028\u2029]/
/** Linear equivalent of `/D1_ERROR\b.*\breset\b/i`: on one line, "reset" must follow the first D1_ERROR token (the backtracking form is quadratic on repeated tokens). The remainder starts after a non-word character, so slicing cannot create a false word boundary. */
function isD1ResetMessage(message:string):boolean{
  for(const line of message.split(LINE_TERMINATORS)){const token=D1_ERROR_TOKEN.exec(line);if(token!==null&&RESET_WORD.test(line.slice(token.index+token[0].length)))return true}
  return false
}
type D1MessageClass="conflict"|"foreign_key"|"not_null"|"check"|"retryable"
/** D1 surfaces SQLite failures without machine codes, so classification falls back to stable SQLite message markers. */
function classifyD1Message(error:unknown):D1MessageClass|undefined{
  for(const message of providerMessages(error)){
    if(message.includes("UNIQUE constraint failed"))return "conflict"
    if(message.includes("FOREIGN KEY constraint failed"))return "foreign_key"
    if(message.includes("NOT NULL constraint failed"))return "not_null"
    if(message.includes("CHECK constraint failed"))return "check"
    if(message.includes("SQLITE_BUSY")||message.includes("database is locked")||message.includes("Overloaded")||message.includes("Network connection lost")||isD1ResetMessage(message))return "retryable"
  }
  return undefined
}
/** Every string or numeric `code`/`errno` found along the (bounded) cause chain, so a wrapper's own code cannot hide the driver's. */
function chainCodes(error:unknown):(string|number)[]{const codes:(string|number)[]=[];for(const current of causeChain(error))for(const code of [current.code,current.errno])if(typeof code==="string"||typeof code==="number")codes.push(code);return codes}
const MYSQL_LOCK_WAIT_CODES:readonly (string|number)[]=["ER_LOCK_WAIT_TIMEOUT",1205,"1205"]
const MYSQL_DUPLICATE_CODES:readonly (string|number)[]=["ER_DUP_ENTRY",1062,"1062"]
const SQLITE_LOCK_CODES:readonly (string|number)[]=["SQLITE_BUSY","SQLITE_LOCKED",5,6]
const SQLITE_UNIQUE_CODES:readonly (string|number)[]=["SQLITE_CONSTRAINT_UNIQUE",2067,"SQLITE_CONSTRAINT_PRIMARYKEY",1555]
/**
 * Detail-free class of a database failure, from machine codes along the cause chain (drizzle wraps driver errors) and,
 * for D1, stable SQLite message markers. Provider text is inspected but never copied. Anything not positively
 * recognised is `unknown`. PostgreSQL: SQLSTATE 40P01, 40001, 55P03, 23505. MySQL: errno 1213 (InnoDB reports it
 * with SQLSTATE 40001, so it is a deadlock, not a serialization failure), 1205, 1062.
 */
export function classifyPersistenceFailure(error:unknown,dialect:DrizzleDialect):PersistenceFailureClassification{
  if(error instanceof FrameworkCoreError)return (error as {classification?:PersistenceFailureClassification}).classification??"unknown"
  const codes=chainCodes(error)
  if(dialect==="postgresql"){
    if(codes.includes("40P01"))return "deadlock"
    if(codes.includes("40001"))return "serialization_failure"
    if(codes.includes("55P03"))return "lock_timeout"
    if(codes.includes("23505"))return "unique_violation"
  }else if(dialect==="mysql"){
    if(isMySqlDeadlock(error))return "deadlock"
    if(codes.some(code=>MYSQL_LOCK_WAIT_CODES.includes(code)))return "lock_timeout"
    if(codes.some(code=>MYSQL_DUPLICATE_CODES.includes(code)))return "unique_violation"
  }else{
    if(codes.some(code=>SQLITE_LOCK_CODES.includes(code)))return "lock_timeout"
    if(codes.some(code=>SQLITE_UNIQUE_CODES.includes(code)))return "unique_violation"
    for(const message of providerMessages(error)){
      if(message.includes("UNIQUE constraint failed"))return "unique_violation"
      if(message.includes("SQLITE_BUSY")||message.includes("database is locked"))return "lock_timeout"
    }
  }
  return "unknown"
}
/** Converts provider failures using machine codes (and, for D1, stable SQLite markers); SQL text and provider messages are never copied. */
export function normalizeDrizzleError(error:unknown,dialect:DrizzleDialect):FrameworkCoreError{
  if(error instanceof FrameworkCoreError)return error
  const code=machineCode(error);const classification=classifyPersistenceFailure(error,dialect);const details=code===undefined?{dialect}:{dialect,providerCode:String(code)}
  if(dialect==="postgresql"){
    if(code==="23505")return new ConflictError("A record with this value already exists",details,classification)
    if(code==="23503")return new BusinessRuleError("Referenced record not found",details)
    if(code==="23502")return new ValidationError("A required field is missing",details)
    if(code==="23514")return new BusinessRuleError("A validation check failed",details)
    if(code==="40001")return new RetryablePersistenceError("Serialization failure detected — retry the operation",{postgresCode:code},classification)
    if(code==="40P01")return new RetryablePersistenceError("Deadlock detected — retry the operation",{postgresCode:code},classification)
    if(code==="57014")return new TimeoutError("The database statement exceeded its deadline",details)
    if(code==="55P03")return new TimeoutError("The database could not acquire a lock in time",details,classification)
    // 42501 is also a missing grant (a configuration fault); only a row level security refusal is the caller's.
    if(code==="42501"&&providerMessages(error).some(message=>message.includes("row-level security policy")))return new ForbiddenError("The database's row level security refused the write",details)
  }else if(dialect==="d1"){
    if(code==="SQLITE_CONSTRAINT_UNIQUE"||code===2067||code==="SQLITE_CONSTRAINT_PRIMARYKEY"||code===1555)return new ConflictError("A record with this value already exists",details,classification)
    if(code==="SQLITE_CONSTRAINT_FOREIGNKEY"||code===787)return new BusinessRuleError("Referenced record not found",details)
    if(code==="SQLITE_CONSTRAINT_NOTNULL"||code===1299)return new ValidationError("A required field is missing",details)
    if(code==="SQLITE_CONSTRAINT_CHECK"||code===275)return new BusinessRuleError("A validation check failed",details)
    if(code==="SQLITE_BUSY"||code==="SQLITE_LOCKED"||code===5||code===6)return new RetryablePersistenceError("Persistence is temporarily unavailable",details,classification)
    switch(classifyD1Message(error)){
      case "conflict":return new ConflictError("A record with this value already exists",details,classification)
      case "foreign_key":return new BusinessRuleError("Referenced record not found",details)
      case "not_null":return new ValidationError("A required field is missing",details)
      case "check":return new BusinessRuleError("A validation check failed",details)
      case "retryable":return new RetryablePersistenceError("Persistence is temporarily unavailable",details,classification)
      default:break
    }
  }else{
    if(code==="ER_DUP_ENTRY"||code===1062)return new ConflictError("A record with this value already exists",details,classification)
    if(code==="ER_NO_REFERENCED_ROW_2"||code===1452)return new BusinessRuleError("Referenced record not found",details)
    if(code==="ER_ROW_IS_REFERENCED_2"||code===1451)return new BusinessRuleError("Referenced record not found",details)
    if(code==="ER_BAD_NULL_ERROR"||code===1048)return new ValidationError("A required field is missing",details)
    if(code==="ER_CHECK_CONSTRAINT_VIOLATED"||code===3819)return new BusinessRuleError("A validation check failed",details)
    if(code==="ER_LOCK_DEADLOCK"||code===1213||code==="ER_LOCK_WAIT_TIMEOUT"||code===1205)return new RetryablePersistenceError("Persistence is temporarily unavailable",details,classification)
    if(code==="ER_QUERY_TIMEOUT"||code===3024)return new TimeoutError("The database statement exceeded its deadline",details)
  }
  return missingDomainError(error,dialect==="postgresql"?"postgres":dialect)??new PersistenceError("Persistence operation failed",details,classification)
}
export function rethrowNormalizedDrizzleError(error:unknown,dialect:DrizzleDialect):never{throw normalizeDrizzleError(error,dialect)}
/** True when the failure (or any wrapped cause, e.g. a DrizzleQueryError) is a unique-constraint violation. */
export function isUniqueViolation(error:unknown,dialect:DrizzleDialect):boolean{
  if(error instanceof ConflictError)return true
  if(error instanceof FrameworkCoreError)return false
  for(const current of causeChain(error)){
    const code=current.code??current.errno
    if(dialect==="postgresql"&&code==="23505")return true
    if(dialect==="mysql"&&(code==="ER_DUP_ENTRY"||code===1062))return true
    if(dialect==="d1"&&(code==="SQLITE_CONSTRAINT_UNIQUE"||code===2067||code==="SQLITE_CONSTRAINT_PRIMARYKEY"||code===1555))return true
  }
  return dialect==="d1"&&classifyD1Message(error)==="conflict"
}
/** Name of the violated constraint reported by the driver (PostgreSQL `constraint`), searched along the cause chain. */
export function violatedConstraintName(error:unknown):string|undefined{for(const current of causeChain(error))if(typeof current.constraint==="string"&&current.constraint.length>0)return current.constraint;return undefined}
/** MySQL error codes (string `code` or numeric `errno`) the framework reasons about. */
const MYSQL_CODE_ALIASES:Readonly<Record<string,readonly (string|number)[]>>={
  ER_DUP_ENTRY:["ER_DUP_ENTRY",1062,"1062"],
  ER_LOCK_WAIT_TIMEOUT:["ER_LOCK_WAIT_TIMEOUT",1205,"1205"],
  ER_QUERY_INTERRUPTED:["ER_QUERY_INTERRUPTED",1317,"1317"],
  ER_QUERY_TIMEOUT:["ER_QUERY_TIMEOUT",3024,"3024"],
}
/**
 * True when the failure carries the given MySQL error, either as a raw driver error along the
 * cause chain or as an already-normalized framework error whose details name the provider code.
 */
export function hasMySqlErrorCode(error:unknown,name:keyof typeof MYSQL_CODE_ALIASES):boolean{
  const aliases=MYSQL_CODE_ALIASES[name]!
  if(error instanceof FrameworkCoreError){const details=error.details as Record<string,unknown>|undefined;return details!==undefined&&details!==null&&typeof details==="object"&&details.dialect==="mysql"&&aliases.includes(details.providerCode as string)}
  for(const current of causeChain(error)){const code=current.code??current.errno;if((typeof code==="string"||typeof code==="number")&&aliases.includes(code))return true}
  return false
}
/**
 * MySQL reports the violated unique index only inside the message:
 * "Duplicate entry '<value>' for key '<table>.<index>'" (8.0.19+) or "... for key '<index>'".
 * The key is always the trailing quoted token, so a value that itself contains "for key '...'"
 * cannot spoof it. Identifiers are matched strictly; anything else yields undefined.
 */
const MYSQL_DUPLICATE_KEY=/^Duplicate entry '[\s\S]*' for key '((?:[A-Za-z0-9_$]{1,64}\.)?[A-Za-z0-9_$]{1,64})'$/
/**
 * Name of the unique index violated by a MySQL duplicate-key error (ER_DUP_ENTRY), read from the
 * driver's `sqlMessage` along the cause chain. Used only for classification; never copied into errors.
 */
export function mysqlDuplicateKeyName(error:unknown):string|undefined{
  for(const current of causeChain(error)){
    const code=current.code??current.errno
    if(code!=="ER_DUP_ENTRY"&&code!==1062)continue
    const message=current.sqlMessage
    if(typeof message!=="string"||message.length>4096)return undefined
    return MYSQL_DUPLICATE_KEY.exec(message)?.[1]
  }
  return undefined
}
/**
 * Resolves the mapped field for a MySQL duplicate-key violation. Both the reported "table.index"
 * form and the bare "index" form are looked up (own properties only).
 */
export function mysqlConstraintField(error:unknown,constraintMap:Readonly<Record<string,string>>):string|undefined{
  const key=mysqlDuplicateKeyName(error);if(key===undefined)return undefined
  const dot=key.indexOf(".");const candidates=dot===-1?[key]:[key,key.slice(dot+1)]
  for(const candidate of candidates)if(Object.prototype.hasOwnProperty.call(constraintMap,candidate)){const field=constraintMap[candidate];if(typeof field==="string"&&field.length>0)return field}
  return undefined
}
/**
 * Normalizes a MySQL write failure. A duplicate-key violation on a unique index listed in `constraintMap` becomes a
 * ConflictError carrying the mapped field; the index name, value and message are never exposed.
 */
export function rethrowMySqlWriteError(error:unknown,constraintMap:Readonly<Record<string,string>>|undefined):never{
  const normalized=normalizeDrizzleError(error,"mysql")
  if(constraintMap&&normalized instanceof ConflictError&&!(error instanceof ConflictError)){const field=mysqlConstraintField(error,constraintMap);if(field!==undefined)throw new ConflictError(normalized.message,{...(normalized.details as Record<string,unknown>),field})}
  throw normalized
}
