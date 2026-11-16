import { fork } from 'node:child_process';
import { fileURLToPath } from 'node:url';

/** 定时与手动入口共享一个进程；只在退出后释放句柄，超时也不会叠加任务。 */
export function createRetentionRunner({ launch = fork, workerUrl = new URL('./metrics-retention-worker.js', import.meta.url), timeoutMs = 60_000 } = {}) {
  let active = null;
  let stopping = false;
  function run() {
    if (stopping) return Promise.reject(new Error('监控历史维护已停止'));
    if (active) return active.promise;
    const child = launch(fileURLToPath(workerUrl), [], {
      env: { ...process.env, DB_PATH: process.env.DB_PATH || fileURLToPath(new URL('../../data/opsdash.db', import.meta.url)) },
      execArgv: [], stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
    });
    let resolve, reject, message, processError, timedOut = false;
    const promise = new Promise((yes, no) => { resolve = yes; reject = no; });
    active = { child, promise };
    child.stderr?.on('data', () => {}); // 排空原生警告；不回传可能含私有路径的完整 stderr。
    child.on('message', value => { message = value; });
    const timer = setTimeout(() => { timedOut = true; child.kill('SIGKILL'); }, timeoutMs);
    child.once('error', error => { processError = error; });
    child.once('close', code => {
      clearTimeout(timer);
      active = null;
      if (timedOut) reject(new Error('监控历史维护超时，未提交批次将回滚，下轮继续'));
      else if (processError) reject(processError);
      else if (code !== 0 || message?.error || !message?.result) reject(new Error(message?.error || '监控历史维护进程异常退出'));
      else resolve(message.result);
    });
    return promise;
  }
  function stop() {
    stopping = true;
    active?.child.kill('SIGKILL');
  }
  return { run, stop };
}

const runner = createRetentionRunner();
export const runMetricsRetention = () => runner.run();
export const stopMetricsRetention = () => runner.stop();
