import Database from '../lib/sqlite.js';
import { retainMetrics } from './metrics-retention.js';

// 不导入 db.js，避免辅助进程执行初始化迁移或启动任何业务定时器。
let database;
try {
  database = new Database(process.env.DB_PATH);
  database.pragma('busy_timeout = 0');
  const result = await retainMetrics(database);
  process.send?.({ result });
} catch (error) {
  process.send?.({ error: error.message });
  process.exitCode = 1;
} finally {
  database?.close();
  process.disconnect?.();
}
