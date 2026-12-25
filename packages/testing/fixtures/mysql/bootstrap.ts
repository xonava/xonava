import {readFile} from "node:fs/promises"
import {dirname,join} from "node:path"
import {fileURLToPath} from "node:url"
import type {Pool} from "mysql2/promise"

export const MYSQL_FIXTURE_MIGRATIONS=["0001_framework.sql","0002_workflow_signal_buffering.sql","0003_schedule_next_run_nullable.sql","0004_job_partition_head_index.sql","0005_job_scope_key.sql","0006_byte_exact_identifiers.sql","0007_schema_version.sql","0008_schedule_failure_count.sql","0009_workflow_signal_scope.sql","0010_durable_execution_authority.sql","0011_utc_timestamp_defaults.sql","0012_quarantine_and_retention.sql","0013_idempotency_scope_width.sql","0014_workflow_children.sql","0015_indexes_and_retention.sql","0016_dispatch_indexes.sql","0017_audit_chain.sql","0018_tenant_fairness.sql","0019_audit_reason.sql","0020_approvals.sql","0021_machine_identity.sql", "0022_webhooks.sql", "0023_data_governance.sql", "0024_trace_context.sql", "0025_audit_coverage.sql","0026_notifications.sql","0027_quotas.sql"] as const

/** The statements of one fixture migration (`;`-separated, comment lines dropped). */
export async function readMySqlMigrationStatements(name:(typeof MYSQL_FIXTURE_MIGRATIONS)[number]):Promise<string[]>{
  const source=await readFile(join(dirname(fileURLToPath(import.meta.url)),"migrations",name),"utf8")
  return source.split("\n").filter(line=>!line.trim().startsWith("--")).join("\n").split(";").map(value=>value.trim()).filter(Boolean)
}

export async function bootstrapMySqlFixture(pool:Pool):Promise<void>{for(const statement of await readMySqlMigrationStatements("0001_framework.sql"))await pool.query(statement);const [columns]=await pool.query("SELECT COLUMN_NAME FROM information_schema.COLUMNS WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME='temporal_heads'");const names=new Set((columns as {COLUMN_NAME:string}[]).map(row=>row.COLUMN_NAME));if(!names.has("occurred_at"))await pool.query("ALTER TABLE temporal_heads ADD occurred_at DATETIME(3) NOT NULL DEFAULT '1970-01-01 00:00:00.000'");if(!names.has("kind"))await pool.query("ALTER TABLE temporal_heads ADD kind VARCHAR(16) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT 'created'");const [workflowColumns]=await pool.query("SELECT COLUMN_NAME FROM information_schema.COLUMNS WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME='workflows' AND COLUMN_NAME='failure'");if((workflowColumns as unknown[]).length===0)await pool.query("ALTER TABLE workflows ADD failure JSON NULL");await applyMySqlSignalBufferingMigration(pool);await applyMySqlScheduleNextRunNullableMigration(pool);await applyMySqlJobPartitionHeadIndexMigration(pool);await applyMySqlJobScopeKeyMigration(pool);await applyMySqlByteExactIdentifiersMigration(pool);await applyMySqlSchemaVersionMigration(pool);await applyMySqlScheduleFailureCountMigration(pool);await applyMySqlWorkflowSignalScopeMigration(pool);await applyMySqlDurableExecutionAuthorityMigration(pool);await applyMySqlUtcTimestampDefaultsMigration(pool);await applyMySqlQuarantineAndRetentionMigration(pool);await applyMySqlIdempotencyScopeWidthMigration(pool);await applyMySqlWorkflowChildrenMigration(pool);await applyMySqlIndexesAndRetentionMigration(pool);await applyMySqlDispatchIndexesMigration(pool);await applyMySqlAuditChainMigration(pool);await applyMySqlAuditReasonMigration(pool);for(const statement of await readMySqlMigrationStatements("0020_approvals.sql"))await pool.query(statement);await applyMySqlMachineIdentityMigration(pool);for(const statement of await readMySqlMigrationStatements("0022_webhooks.sql"))await pool.query(statement); await applyMySqlDataGovernanceMigration(pool);await applyMySqlTraceContextMigration(pool);await applyMySqlAuditCoverageMigration(pool);for(const file of ["0026_notifications.sql","0027_quotas.sql"] as const)for(const statement of await readMySqlMigrationStatements(file))await pool.query(statement)}

/** Applies 0002 once: MySQL cannot guard ADD COLUMN, so the migration runs only while `workflow_signals.seq` is missing. */
export async function applyMySqlSignalBufferingMigration(pool:Pool):Promise<boolean>{
  const [seq]=await pool.query("SELECT 1 FROM information_schema.COLUMNS WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME='workflow_signals' AND COLUMN_NAME='seq'")
  if((seq as unknown[]).length>0)return false
  for(const statement of await readMySqlMigrationStatements("0002_workflow_signal_buffering.sql"))await pool.query(statement)
  return true
}

/** Applies 0003 (schedules.next_run_at becomes nullable). `MODIFY` restates the column, so re-applying is harmless. */
export async function applyMySqlScheduleNextRunNullableMigration(pool:Pool):Promise<void>{
  for(const statement of await readMySqlMigrationStatements("0003_schedule_next_run_nullable.sql"))await pool.query(statement)
}

/** Applies 0004 once: MySQL cannot guard ADD KEY, so the migration runs only while `jobs_partition_head_idx` is missing. */
export async function applyMySqlJobPartitionHeadIndexMigration(pool:Pool):Promise<boolean>{
  const [existing]=await pool.query("SELECT 1 FROM information_schema.STATISTICS WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME='jobs' AND INDEX_NAME='jobs_partition_head_idx'")
  if((existing as unknown[]).length>0)return false
  for(const statement of await readMySqlMigrationStatements("0004_job_partition_head_index.sql"))await pool.query(statement)
  return true
}

/**
 * Applies 0005 once: MySQL cannot guard ADD COLUMN, so the migration runs only while `jobs.scope_key` is missing.
 * A statement whose table does not exist in this database is skipped (isolated test databases create only some tables).
 */
export async function applyMySqlJobScopeKeyMigration(pool:Pool):Promise<boolean>{
  const [existing]=await pool.query("SELECT 1 FROM information_schema.COLUMNS WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME='jobs' AND COLUMN_NAME='scope_key'")
  if((existing as unknown[]).length>0)return false
  for(const statement of await readMySqlMigrationStatements("0005_job_scope_key.sql")){
    const table=/^ALTER TABLE (\w+)/.exec(statement)?.[1]
    if(table){const [found]=await pool.query("SELECT 1 FROM information_schema.TABLES WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME=?",[table]);if((found as unknown[]).length===0)continue}
    await pool.query(statement)
  }
  return true
}

/**
 * Applies 0006 (byte-exact identifier columns). `tables` limits it to the tables an isolated database holds. The sequence/temporal
 * statements add `scope_hash` (not re-runnable), so a table that already has it is skipped; the MODIFY statements are re-applicable.
 */
export async function applyMySqlByteExactIdentifiersMigration(pool:Pool,tables?:readonly string[]):Promise<void>{
  for(const statement of await readMySqlMigrationStatements("0006_byte_exact_identifiers.sql")){
    const table=/^ALTER TABLE ([a-z_]+)/.exec(statement)?.[1]
    if(table===undefined||(tables&&!tables.includes(table)))continue
    if(statement.includes("ADD COLUMN scope_hash")){
      const [existing]=await pool.query("SELECT 1 FROM information_schema.COLUMNS WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME=? AND COLUMN_NAME='scope_hash'",[table])
      if((existing as unknown[]).length>0)continue
    }
    await pool.query(statement)
  }
}

/** Applies 0007 (the framework schema version table). The table is created IF NOT EXISTS and rows are inserted with INSERT IGNORE, so re-applying is harmless. */
export async function applyMySqlSchemaVersionMigration(pool:Pool):Promise<void>{
  for(const statement of await readMySqlMigrationStatements("0007_schema_version.sql"))await pool.query(statement)
}

/**
 * Applies 0008 once: MySQL cannot guard ADD COLUMN, so the migration runs only while `schedules.failure_count` is missing.
 * Returns false when it was already applied or when this database has no `schedules` table (isolated test databases create only some tables).
 */
export async function applyMySqlScheduleFailureCountMigration(pool:Pool):Promise<boolean>{
  const [table]=await pool.query("SELECT 1 FROM information_schema.TABLES WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME='schedules'")
  if((table as unknown[]).length===0)return false
  const [existing]=await pool.query("SELECT 1 FROM information_schema.COLUMNS WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME='schedules' AND COLUMN_NAME='failure_count'")
  if((existing as unknown[]).length>0)return false
  for(const statement of await readMySqlMigrationStatements("0008_schedule_failure_count.sql"))await pool.query(statement)
  return true
}

/**
 * Applies 0009 once: MySQL cannot guard DROP PRIMARY KEY, so the migration runs only while `workflow_signals_id_idx` is
 * missing. Returns false when it was already applied or when this database has no `workflow_signals` table.
 */
export async function applyMySqlWorkflowSignalScopeMigration(pool:Pool):Promise<boolean>{
  const [table]=await pool.query("SELECT 1 FROM information_schema.TABLES WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME='workflow_signals'")
  if((table as unknown[]).length===0)return false
  const [existing]=await pool.query("SELECT 1 FROM information_schema.STATISTICS WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME='workflow_signals' AND INDEX_NAME='workflow_signals_id_idx'")
  if((existing as unknown[]).length>0)return false
  for(const statement of await readMySqlMigrationStatements("0009_workflow_signal_scope.sql"))await pool.query(statement)
  return true
}

/**
 * Applies 0010: MySQL cannot guard ADD COLUMN, so each ALTER runs only while its table lacks `authority`; a table this database does not
 * hold (isolated test databases create only some) is skipped, and the schema version row is recorded only where that table exists.
 * Returns true when at least one column was added.
 */
export async function applyMySqlDurableExecutionAuthorityMigration(pool:Pool):Promise<boolean>{
  let applied=false
  for(const statement of await readMySqlMigrationStatements("0010_durable_execution_authority.sql")){
    const table=/^ALTER TABLE (\w+)/.exec(statement)?.[1]??/^INSERT IGNORE INTO (\w+)/.exec(statement)?.[1]
    if(table===undefined)continue
    const [found]=await pool.query("SELECT 1 FROM information_schema.TABLES WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME=?",[table])
    if((found as unknown[]).length===0)continue
    if(statement.startsWith("ALTER TABLE")){
      const [existing]=await pool.query("SELECT 1 FROM information_schema.COLUMNS WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME=? AND COLUMN_NAME='authority'",[table])
      if((existing as unknown[]).length>0)continue
      applied=true
    }
    await pool.query(statement)
  }
  return applied
}

/**
 * Applies 0011 (UTC expression defaults). SET DEFAULT is re-runnable; a statement whose table this database does not hold (isolated test
 * databases create only some) is skipped, and the schema version row is recorded only where its table exists.
 */
export async function applyMySqlUtcTimestampDefaultsMigration(pool:Pool):Promise<void>{
  for(const statement of await readMySqlMigrationStatements("0011_utc_timestamp_defaults.sql")){
    const table=/^ALTER TABLE (\w+)/.exec(statement)?.[1]??/^INSERT IGNORE INTO (\w+)/.exec(statement)?.[1]
    if(table===undefined)continue
    const [found]=await pool.query("SELECT 1 FROM information_schema.TABLES WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME=?",[table])
    if((found as unknown[]).length>0)await pool.query(statement)
  }
}

/**
 * Applies 0012 (quarantine and retention columns). MySQL cannot guard ADD COLUMN or a key swap, so each ALTER runs only while its column
 * (or key column) is missing; a statement whose table this database does not hold (isolated test databases create only some) is skipped,
 * a backfill UPDATE runs only in the call that added its table's column, and the schema version row is recorded only where its table
 * exists. Returns true when at least one change was applied.
 */
export async function applyMySqlQuarantineAndRetentionMigration(pool:Pool):Promise<boolean>{
  let applied=false
  const added=new Set<string>()
  for(const statement of await readMySqlMigrationStatements("0012_quarantine_and_retention.sql")){
    const table=/^(?:ALTER TABLE|UPDATE|INSERT IGNORE INTO) (\w+)/.exec(statement)?.[1]
    if(table===undefined)continue
    const [found]=await pool.query("SELECT 1 FROM information_schema.TABLES WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME=?",[table])
    if((found as unknown[]).length===0)continue
    const column=/^ALTER TABLE \w+ ADD COLUMN (\w+) /.exec(statement)
    const key=/^ALTER TABLE \w+ (?:DROP KEY \w+, )?ADD KEY (\w+) \(([^)]*)\)/.exec(statement)
    if(column){
      const [existing]=await pool.query("SELECT 1 FROM information_schema.COLUMNS WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME=? AND COLUMN_NAME=?",[table,column[1]])
      if((existing as unknown[]).length>0)continue
      added.add(table)
    }else if(key){
      const wanted=key[2]!.split(",").map(value=>value.trim())
      const [existing]=await pool.query("SELECT COLUMN_NAME FROM information_schema.STATISTICS WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME=? AND INDEX_NAME=? ORDER BY SEQ_IN_INDEX",[table,key[1]])
      if(JSON.stringify((existing as {COLUMN_NAME:string}[]).map(row=>row.COLUMN_NAME))===JSON.stringify(wanted))continue
    }else if(statement.startsWith("UPDATE")&&!added.has(table))continue
    await pool.query(statement)
    if(!statement.startsWith("INSERT"))applied=true
  }
  return applied
}

/**
 * Applies 0013 (idempotency scope width). MODIFY restates the column, so re-applying is harmless; a statement whose table this database
 * does not hold (isolated test databases create only some) is skipped, and the schema version row is recorded only where its table exists.
 */
export async function applyMySqlIdempotencyScopeWidthMigration(pool:Pool):Promise<void>{
  for(const statement of await readMySqlMigrationStatements("0013_idempotency_scope_width.sql")){
    const table=/^(?:ALTER TABLE|INSERT IGNORE INTO) (\w+)/.exec(statement)?.[1]
    if(table===undefined)continue
    const [found]=await pool.query("SELECT 1 FROM information_schema.TABLES WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME=?",[table])
    if((found as unknown[]).length>0)await pool.query(statement)
  }
}

/** Applies 0014 (child workflows) once: MySQL cannot guard ADD COLUMN, so it runs only while `workflows.parent_id` is missing and the table exists. */
export async function applyMySqlWorkflowChildrenMigration(pool:Pool):Promise<boolean>{
  const [table]=await pool.query("SELECT 1 FROM information_schema.TABLES WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME='workflows'")
  if((table as unknown[]).length===0)return false
  const [existing]=await pool.query("SELECT 1 FROM information_schema.COLUMNS WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME='workflows' AND COLUMN_NAME='parent_id'")
  if((existing as unknown[]).length>0)return false
  for(const statement of await readMySqlMigrationStatements("0014_workflow_children.sql")){
    const target=/^(?:ALTER TABLE|INSERT IGNORE INTO) (\w+)/.exec(statement)?.[1]
    if(target===undefined)continue
    const [found]=await pool.query("SELECT 1 FROM information_schema.TABLES WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME=?",[target])
    if((found as unknown[]).length>0)await pool.query(statement)
  }
  return true
}

/**
 * Applies 0015 (indexes for the periodic and admin queries). MySQL cannot guard ADD KEY or ADD COLUMN, so each ALTER runs only while its first added
 * key (or column) is missing: the fixture resets some tables on every run and keeps others. A statement whose table does not exist in this database is skipped
 * (isolated test databases create only some tables). Returns whether any statement ran.
 */
export async function applyMySqlIndexesAndRetentionMigration(pool:Pool):Promise<boolean>{return applyGuardedMySqlMigration(pool,"0015_indexes_and_retention.sql")}

/** Applies 0016 (the job claim-order index and delivery discovery index), guarded the same way as 0015. */
export async function applyMySqlDispatchIndexesMigration(pool:Pool):Promise<boolean>{return applyGuardedMySqlMigration(pool,"0016_dispatch_indexes.sql")}

/** Applies only the `jobs` statement of 0016 (the claim-order column and key), for isolated databases that hold the jobs table alone. */
export async function applyMySqlJobClaimOrderMigration(pool:Pool):Promise<boolean>{return applyGuardedMySqlMigration(pool,"0016_dispatch_indexes.sql","jobs")}

async function applyGuardedMySqlMigration(pool:Pool,name:(typeof MYSQL_FIXTURE_MIGRATIONS)[number],onlyTable?:string):Promise<boolean>{
  let applied=false
  for(const statement of await readMySqlMigrationStatements(name)){
    const target=/^(?:ALTER TABLE|INSERT IGNORE INTO|CREATE TABLE IF NOT EXISTS) (\w+)/.exec(statement)?.[1]
    if(target===undefined||(onlyTable!==undefined&&target!==onlyTable))continue
    const [found]=await pool.query("SELECT 1 FROM information_schema.TABLES WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME=?",[target])
    if((found as unknown[]).length===0&&!statement.startsWith("CREATE TABLE"))continue
    const added=/ADD (KEY|COLUMN) (\w+)/.exec(statement)
    if(added!==undefined&&added!==null){
      const [existing]=await pool.query(added[1]==="KEY"?"SELECT 1 FROM information_schema.STATISTICS WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME=? AND INDEX_NAME=?":"SELECT 1 FROM information_schema.COLUMNS WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME=? AND COLUMN_NAME=?",[target,added[2]])
      if((existing as unknown[]).length>0)continue
    }
    await pool.query(statement)
    applied=true
  }
  return applied
}

/**
 * Applies 0017 (tamper-evident audit records), guarded like 0015: the ALTER runs only while `audit.seal` is missing. The marker table is created
 * only where the guarded ALTER's table exists, so isolated databases that hold no audit table are left alone.
 */
export async function applyMySqlAuditChainMigration(pool:Pool):Promise<boolean>{
  const [audit]=await pool.query("SELECT 1 FROM information_schema.TABLES WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME='audit'")
  if((audit as unknown[]).length===0)return false
  return applyGuardedMySqlMigration(pool,"0017_audit_chain.sql")
}

/** Applies 0021 (the machine identity tables): `CREATE TABLE IF NOT EXISTS`, and its version row where that table exists. */
export async function applyMySqlMachineIdentityMigration(pool:Pool):Promise<boolean>{return applyGuardedMySqlMigration(pool,"0021_machine_identity.sql")}

/** Applies 0019 (the audit reason column), only where the audit table exists and lacks it. */
export async function applyMySqlAuditReasonMigration(pool:Pool):Promise<boolean>{return applyGuardedMySqlMigration(pool,"0019_audit_reason.sql","audit")}
/** Applies 0023 (legal holds and the gate row), which every delete of the framework reads. */
export async function applyMySqlDataGovernanceMigration(pool:Pool):Promise<boolean>{return applyGuardedMySqlMigration(pool,"0023_data_governance.sql")}
/** Applies 0024 (the trace context columns of jobs and workflows). */
export async function applyMySqlTraceContextMigration(pool:Pool):Promise<boolean>{return applyGuardedMySqlMigration(pool,"0024_trace_context.sql")}
/** Applies 0025 (audit chain heads and sealed outbox rows), guarded: the ALTER only where the outbox table exists and lacks the columns. */
export async function applyMySqlAuditCoverageMigration(pool:Pool):Promise<boolean>{return applyGuardedMySqlMigration(pool,"0025_audit_coverage.sql")}
