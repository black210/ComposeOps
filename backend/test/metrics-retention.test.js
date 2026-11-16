import './helpers/isolated-db.js';
import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import Database from '../src/lib/sqlite.js';
import db, { runMigrations } from '../src/lib/db.js';
import { retainMetrics } from '../src/services/metrics-retention.js';
import { createRetentionRunner, runMetricsRetention } from '../src/services/metrics-retention-runner.js';
import { queryHistoricalMetrics } from '../src/services/metrics.js';
import { randomBytes } from 'node:crypto';

const bucket = 300_000, day = 86_400_000;
const now = Math.floor(Date.now() / bucket) * bucket;
const insert = db.prepare(`INSERT INTO container_metrics
  (container_id,metric_type,value,unit,timestamp,sample_count,resolution_seconds) VALUES(?,?,?,?,?,?,?)`);
const row = (value, timestamp, count = 1, resolution = 0, container = 'app', unit = '%') => insert.run(container, 'cpu', value, unit, timestamp, count, resolution);
const rows = () => db.prepare('SELECT * FROM container_metrics ORDER BY timestamp, id').all();
function restoreEnvironment(values) {
  for (const [key, value] of Object.entries(values)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
}
test.beforeEach(() => db.exec('DELETE FROM container_metrics'));

test('retention: 跨批次与迟到样本保留权重；重复运行不改写已汇总数据', async () => {
  const old = now - 8 * day;
  row(10, old, 3, 300);
  row(30, old + 1000);
  row(50, old + 2000);
  row(8, now - 31 * day);
  row(99, now - 7 * day + 500); // 未满七天的完整时间桶不处理。
  const result = await retainMetrics(db, { now, batchSize: 1 });
  assert.equal(result.complete, true);
  assert.equal(result.processedRaw, 2);
  assert.equal(result.deleted30d, 1);
  const aggregate = rows().find(r => r.timestamp === old);
  assert.equal(aggregate.value, 22);
  assert.equal(aggregate.sample_count, 5);
  assert.equal(aggregate.resolution_seconds, 300);
  const before = rows();
  const repeated = await retainMetrics(db, { now });
  assert.equal(repeated.processedRaw, 0);
  assert.equal(repeated.writtenBuckets, 0);
  assert.deepEqual(rows(), before);
  row(70, old + 3000);
  await retainMetrics(db, { now });
  const late = rows().find(r => r.timestamp === old);
  assert.equal(late.sample_count, 6);
  assert.equal(late.value, 30);
});

test('retention: 整桶边界、不同容器与不同单位互不混合', async () => {
  const cutoff = now - 7 * day, expiry = now - 30 * day;
  row(10, cutoff - bucket);
  row(20, cutoff - 1);
  row(30, cutoff);
  row(40, cutoff - 1000, 1, 0, 'other');
  row(50, cutoff - 1000, 1, 0, 'app', 'bytes');
  row(1, expiry - 1);
  row(2, expiry);
  await retainMetrics(db, { now });
  const result = rows();
  assert.equal(result.length, 5);
  assert.equal(result.find(r => r.timestamp === cutoff).resolution_seconds, 0);
  assert.equal(result.find(r => r.timestamp === cutoff - bucket && r.unit === '%' && r.container_id === 'app').value, 15);
  assert.equal(result.find(r => r.timestamp === expiry).value, 2);
});

test('retention: 插入失败原子回滚，原始记录和旧汇总全部保留', async () => {
  const old = now - 8 * day;
  row(10, old, 3, 300); row(30, old + 1000);
  const before = rows();
  db.exec("CREATE TRIGGER reject_rollup BEFORE INSERT ON container_metrics WHEN NEW.resolution_seconds=300 BEGIN SELECT RAISE(ABORT,'test rollback'); END");
  try {
    await assert.rejects(retainMetrics(db, { now }), /test rollback/);
    assert.deepEqual(rows(), before);
  } finally { db.exec('DROP TRIGGER reject_rollup'); }
});

test('retention: 业务持有写锁时退让并按预算退出，下轮可继续', async () => {
  row(20, now - 8 * day);
  const writer = new Database(process.env.DB_PATH);
  writer.exec('BEGIN IMMEDIATE');
  db.pragma('busy_timeout = 0');
  try {
    const result = await retainMetrics(db, { now, budgetMs: 50 });
    assert.equal(result.complete, false);
    assert.equal(result.processedRaw, 0);
  } finally { writer.exec('ROLLBACK'); writer.close(); db.pragma('busy_timeout = 1000'); }
  assert.equal((await retainMetrics(db, { now })).processedRaw, 1);
});

test('retention: v20 旧行迁移、辅助进程执行、加权查询及重跑幂等', async () => {
  const legacy = new Database(':memory:');
  legacy.exec('CREATE TABLE container_metrics(id INTEGER PRIMARY KEY, container_id TEXT, metric_type TEXT, value REAL, unit TEXT, timestamp INTEGER)');
  legacy.exec("INSERT INTO container_metrics VALUES(1,'app','cpu',42,'%',1)");
  legacy.pragma('user_version = 20');
  assert.deepEqual(runMigrations(legacy), [21]);
  assert.equal(legacy.prepare('SELECT sample_count FROM container_metrics').get().sample_count, 1);
  assert.deepEqual(runMigrations(legacy), []);
  legacy.close();
  const old = now - 8 * day;
  row(10, old, 9, 300); row(100, old + 1000);
  const result = await runMetricsRetention();
  assert.equal(result.processedRaw, 1);
  const metrics = queryHistoricalMetrics({ containerId: 'app', metricType: 'cpu', startTime: old, endTime: old + bucket, aggregation: 600 });
  assert.equal(metrics[0].sample_count, 10);
  assert.equal(metrics[0].value, 19);
  assert.equal((await runMetricsRetention()).processedRaw, 0);
});

test('retention runner: 手动与定时共用进程，超时后可重试，停止后拒绝新任务', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'retention-runner-'));
  const worker = join(dir, 'worker.mjs');
  writeFileSync(worker, "setTimeout(()=>{process.send({result:{ok:true}});process.disconnect();},80);");
  const runner = createRetentionRunner({ workerUrl: pathToFileURL(worker), timeoutMs: 2000 });
  try {
    const first = runner.run();
    assert.equal(first, runner.run());
    assert.equal((await first).ok, true);
    runner.stop();
    await assert.rejects(runner.run(), /已停止/);
    writeFileSync(worker, 'setInterval(()=>{},1000);');
    const timeoutRunner = createRetentionRunner({ workerUrl: pathToFileURL(worker), timeoutMs: 500 });
    await assert.rejects(timeoutRunner.run(), /超时/);
    writeFileSync(worker, "process.send({result:{ok:true}});process.disconnect();");
    assert.equal((await timeoutRunner.run()).ok, true);
    timeoutRunner.stop();
  } finally { runner.stop(); rmSync(dir, { recursive: true, force: true }); }
});

test('retention worker: 加密数据库沿用密钥与 WAL，维护后仍为加密文件', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'retention-encrypted-'));
  const previousPath = process.env.DB_PATH, previousKey = process.env.DB_ENCRYPTION_KEY;
  let encrypted;
  const runner = createRetentionRunner();
  try {
    process.env.DB_PATH = join(dir, 'encrypted.db');
    process.env.DB_ENCRYPTION_KEY = randomBytes(32).toString('hex');
    encrypted = new Database(process.env.DB_PATH);
    encrypted.pragma('journal_mode = WAL');
    encrypted.exec(`CREATE TABLE container_metrics(id INTEGER PRIMARY KEY,container_id TEXT,metric_type TEXT,value REAL,unit TEXT,timestamp INTEGER,sample_count INTEGER DEFAULT 1,resolution_seconds INTEGER DEFAULT 0)`);
    encrypted.prepare("INSERT INTO container_metrics VALUES(1,'app','cpu',12,'%',?,1,0)").run(now - 8 * day);
    assert.equal((await runner.run()).processedRaw, 1);
    assert.deepEqual(encrypted.prepare('SELECT value,sample_count,resolution_seconds FROM container_metrics').get(), { value: 12, sample_count: 1, resolution_seconds: 300 });
    assert.equal(encrypted.pragma('quick_check', { simple: true }), 'ok');
  } finally {
    runner.stop(); encrypted?.close();
    restoreEnvironment({ DB_PATH: previousPath, DB_ENCRYPTION_KEY: previousKey });
    rmSync(dir, { recursive: true, force: true });
  }
});
