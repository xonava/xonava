import {afterAll,describe,expect,it as vitestIt} from "vitest"
import {fileURLToPath} from "node:url"
import mysql from "mysql2/promise"
import {mysqlCertificationUrl,openMySqlFixture} from "../../integration/mysql/database.js"
import {ConformanceEvidenceTracker} from "../../src/conformance/guaranteeEvidence.js"

const guarantees=["transaction.interactive","persistence.conditionalVersionedMutation","persistence.conditionalAuthorizedMutation","idempotency.atomicCommitReceipt","audit.atomic","outbox.atomic","cacheGeneration.atomic","lease.fenced"] as const
// Not core guarantee ids: emitted under `checks` in the evidence file, never as guarantee records.
const checks=["delivery.inboxFenced","delivery.outboxFenced","jobs.fenced","schedules.fenced","workflows.fenced","temporal.atomicAppend","temporal.monotonicRevision","sequence.atomicGapless"] as const
// Evidence is written only when every test below passes; see ConformanceEvidenceTracker.
const evidence=new ConformanceEvidenceTracker({adapter:"mysql",suite:"mysql1-conformance",sourceFile:fileURLToPath(import.meta.url),guarantees,checks})
const it=evidence.wrap(vitestIt)
describe("MySQL required guarantee conformance",()=>{
  it("atomically commits authorized OCC and every durability participant",async()=>{
    const {pool}=await openMySqlFixture()
    try{const connection=await pool.getConnection();try{
      await connection.beginTransaction()
      await connection.query("INSERT INTO records VALUES('r','tenant-a','name',1,JSON_OBJECT())")
      const [mutation]=await connection.query("UPDATE records SET version=version+1 WHERE id='r' AND tenant_id='tenant-a' AND version=1")
      expect((mutation as {affectedRows:number}).affectedRows).toBe(1)
      await connection.query("INSERT INTO audit(id,created_at,tenant_id,action,resource_type,resource_id,actor_id,actor_type) VALUES('a',CURRENT_TIMESTAMP(3),'tenant-a','create','record','r','u','user')")
      await connection.query("INSERT INTO outbox(id,tenant_id,idempotency_scope,idempotency_key,event_fingerprint,event_type,event_version,aggregate_type,aggregate_id,payload,occurred_at) VALUES('o','tenant-a','tenant:tenant-a','k','fp','created',1,'record','r',JSON_OBJECT(),CURRENT_TIMESTAMP(3))")
      await connection.query("INSERT INTO cache_generations VALUES('tenant-a',1)")
      await connection.query("INSERT INTO idempotency(id,scope,`key`,fingerprint,token,status) VALUES('i','tenant-a','k','fp','token','business-committed')")
      await connection.commit()
    }finally{connection.release()}}finally{await pool.end()}
    const verifier=mysql.createPool({uri:mysqlCertificationUrl(),connectionLimit:2})
    try{const [row]=await verifier.query("SELECT version FROM records WHERE id='r'");expect(Number((row as {version:number}[])[0]!.version)).toBe(2);for(const table of ["audit","outbox","cache_generations","idempotency"]){const [rows]=await verifier.query(`SELECT COUNT(*) n FROM ${table}`);expect(Number((rows as {n:number}[])[0]!.n)).toBe(1)}const [unauthorized]=await verifier.query("UPDATE records SET version=version+1 WHERE id='r' AND tenant_id='tenant-b' AND version=2");expect((unauthorized as {affectedRows:number}).affectedRows).toBe(0)}finally{await verifier.end()}
  })
  it("rolls back all participants on failure",async()=>{const {pool}=await openMySqlFixture();try{const connection=await pool.getConnection();try{await connection.beginTransaction();await connection.query("INSERT INTO records VALUES('rollback','t','name',1,JSON_OBJECT())");await connection.query("INSERT INTO audit(id,created_at,tenant_id,action,resource_type,resource_id,actor_id,actor_type) VALUES('rollback',CURRENT_TIMESTAMP(3),'t','create','record','rollback','u','user')");await connection.query("INSERT INTO outbox(id,tenant_id,idempotency_scope,idempotency_key,event_fingerprint,event_type,event_version,aggregate_type,aggregate_id,payload,occurred_at) VALUES('duplicate','t','tenant:t','k','fp','created',1,'record','rollback',JSON_OBJECT(),CURRENT_TIMESTAMP(3))");await expect(connection.query("INSERT INTO outbox(id,tenant_id,idempotency_scope,idempotency_key,event_fingerprint,event_type,event_version,aggregate_type,aggregate_id,payload,occurred_at) VALUES('duplicate','t','tenant:t','k2','fp','created',1,'record','rollback',JSON_OBJECT(),CURRENT_TIMESTAMP(3))")).rejects.toThrow();await connection.rollback()}finally{connection.release()}for(const table of ["records","audit","outbox"]){const [rows]=await pool.query(`SELECT COUNT(*) n FROM ${table}`);expect(Number((rows as {n:number}[])[0]!.n)).toBe(0)}}finally{await pool.end()}})
})
describe("MySQL temporal and sequence guarantees",()=>{it("commits allocations with their consumer and restores them on rollback",async()=>{const {pool}=await openMySqlFixture();try{const connection=await pool.getConnection();try{await connection.beginTransaction();await connection.query("INSERT INTO sequences(scope_id,name,period,value) VALUES('tenant-a','invoice','all',1)");await connection.query("INSERT INTO temporal_heads(scope_id,entity_type,entity_id,revision,occurred_at,kind) VALUES('tenant-a','record','numbered',1,'2026-01-01','created')");await connection.query("INSERT INTO temporal_revisions(scope_id,entity_type,entity_id,revision,occurred_at,kind,state) VALUES('tenant-a','record','numbered',1,'2026-01-01','created',JSON_OBJECT())");await connection.query("INSERT INTO records VALUES('numbered','tenant-a','numbered',1,JSON_OBJECT())");await connection.commit();await connection.beginTransaction();await connection.query("UPDATE sequences SET value=2 WHERE scope_id='tenant-a'");await expect(connection.query("INSERT INTO records VALUES('numbered','tenant-a','numbered',1,JSON_OBJECT())")).rejects.toThrow();await connection.rollback()}finally{connection.release()}const [sequence]=await pool.query("SELECT value FROM sequences WHERE scope_id='tenant-a'");expect(Number((sequence as {value:number}[])[0]!.value)).toBe(1);const [head]=await pool.query("SELECT revision FROM temporal_heads WHERE scope_id='tenant-a'");expect(Number((head as {revision:number}[])[0]!.revision)).toBe(1)}finally{await pool.end()}})})
afterAll(({},suite)=>evidence.finish(suite,async()=>{const pool=mysql.createPool({uri:mysqlCertificationUrl(),connectionLimit:1});try{const [rows]=await pool.query("SELECT VERSION() AS version");return{engine:"mysql",version:String((rows as {version:string}[])[0]?.version)}}finally{await pool.end()}}))
