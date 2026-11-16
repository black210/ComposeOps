import { setTimeout as delay } from 'node:timers/promises';

const BUCKET_MS = 300_000;
const DAY_MS = 86_400_000;

/** 有界批次、原子替换；只处理原始行，汇总行仅在迟到样本落入同桶时合并。 */
export async function retainMetrics(database, { now = Date.now(), batchSize = 250, budgetMs = 20_000 } = {}) {
  const started = Date.now();
  const cutoff = Math.floor((now - 7 * DAY_MS) / BUCKET_MS) * BUCKET_MS;
  const expiry = Math.floor((now - 30 * DAY_MS) / BUCKET_MS) * BUCKET_MS;
  const limit = Math.max(1, Math.min(Math.floor(batchSize), 1000));
  const result = { deleted30d: 0, processedRaw: 0, writtenBuckets: 0, batches: 0, complete: false };
  const expired = database.prepare('SELECT id FROM container_metrics WHERE timestamp < ? ORDER BY timestamp, id LIMIT ?');
  const pending = database.prepare(`SELECT id, container_id, metric_type, value, unit, timestamp, sample_count
    FROM container_metrics WHERE resolution_seconds = 0 AND timestamp >= ? AND timestamp < ?
    ORDER BY timestamp, id LIMIT ?`);
  const aggregates = database.prepare(`SELECT id, value, sample_count FROM container_metrics
    WHERE container_id = ? AND metric_type = ? AND timestamp = ? AND resolution_seconds = 300 AND unit IS ?`);
  const remove = database.prepare('DELETE FROM container_metrics WHERE id = ?');
  const insert = database.prepare(`INSERT INTO container_metrics
    (container_id, metric_type, value, unit, timestamp, sample_count, resolution_seconds)
    VALUES (?, ?, ?, ?, ?, ?, 300)`);
  while (Date.now() - started < budgetMs) {
    let transaction = false;
    try {
      // 短事务在读取后立即取得写锁，避免 WAL snapshot 升级失败以及迟到样本丢失。
      database.exec('BEGIN IMMEDIATE');
      transaction = true;
      const obsolete = expired.all(expiry, limit);
      if (obsolete.length) {
        for (const row of obsolete) remove.run(row.id);
        database.exec('COMMIT');
        transaction = false;
        result.deleted30d += obsolete.length;
      } else {
        const rows = pending.all(expiry, cutoff, limit);
        if (!rows.length) {
          database.exec('COMMIT');
          transaction = false;
          result.complete = true;
          break;
        }
        const buckets = new Map();
        for (const row of rows) {
          const timestamp = Math.floor(row.timestamp / BUCKET_MS) * BUCKET_MS;
          const key = JSON.stringify([row.container_id, row.metric_type, row.unit, timestamp]);
          if (!buckets.has(key)) buckets.set(key, { containerId: row.container_id, type: row.metric_type, unit: row.unit, timestamp, sum: 0, count: 0 });
          const bucket = buckets.get(key);
          bucket.sum += row.value * row.sample_count;
          bucket.count += row.sample_count;
        }
        for (const bucket of buckets.values()) {
          for (const old of aggregates.all(bucket.containerId, bucket.type, bucket.timestamp, bucket.unit)) {
            bucket.sum += old.value * old.sample_count;
            bucket.count += old.sample_count;
            remove.run(old.id);
          }
          insert.run(bucket.containerId, bucket.type, bucket.sum / bucket.count, bucket.unit, bucket.timestamp, bucket.count);
        }
        for (const row of rows) remove.run(row.id);
        database.exec('COMMIT');
        transaction = false;
        result.processedRaw += rows.length;
        result.writtenBuckets += buckets.size;
      }
      result.batches++;
    } catch (error) {
      if (transaction) database.exec('ROLLBACK');
      if (!/SQLITE_BUSY|database is locked/i.test(error.message)) throw error;
      // 不等待持锁的业务写入；退出事务后退让，时间预算用尽后下轮续跑。
      await delay(50);
    }
    // 让主进程写入优先获得锁，同时限制首次整理对磁盘的连续压力。
    await delay(5);
  }
  return { ...result, durationMs: Date.now() - started, aggregatedPeriod: '7-30 days' };
}
