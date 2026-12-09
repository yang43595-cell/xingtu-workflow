import { activeBrandId, activeStateDirectory, defaultBrandId } from './config/brand.mjs';
import { executable, resolveCommandInvocation } from './config/machine.mjs';
import { execFile } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { workbookToken } from './registration.mjs';

export const workbookEditType = 'drive.file.edit_v1';
const workbookRefreshRule = activeBrandId === defaultBrandId
  ? '响应飞书星图文件编辑'
  : `响应飞书星图文件编辑-${activeBrandId}`;
const defaultWorkerPath = join(activeStateDirectory, 'sheet-trigger.json.worker');
const execute = promisify(execFile);

function processAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    if (error.code === 'ESRCH') return false;
    if (error.code === 'EPERM') return true;
    return false;
  }
}

export function isActiveBatchWorker(workerPath = defaultWorkerPath) {
  if (!workerPath) return false;
  try {
    const holder = JSON.parse(readFileSync(workerPath, 'utf8'));
    return holder?.role === 'batch' && Number.isInteger(holder.pid) && holder.pid > 0 && processAlive(holder.pid);
  } catch {
    return false;
  }
}

const shanghaiHour = new Intl.DateTimeFormat('en-US', {
  timeZone: 'Asia/Shanghai', hour: 'numeric', hourCycle: 'h23',
});
const shanghaiDate = new Intl.DateTimeFormat('sv-SE', {
  timeZone: 'Asia/Shanghai',
});

// 00:00:00 – 09:59:59 Beijing Time: pause polling and order dispatch.
export function isXingtuQuietHours(timestamp = Date.now()) {
  const hour = Number(shanghaiHour.format(timestamp));
  return hour >= 0 && hour < 10;
}

export function nextXingtuOpenTime(timestamp = Date.now()) {
  if (!isXingtuQuietHours(timestamp)) return timestamp;
  return Date.parse(`${shanghaiDate.format(timestamp)}T10:00:00+08:00`);
}

export function nextBeijingMorningTen(timestamp = Date.now()) {
  if (isXingtuQuietHours(timestamp)) {
    return Date.parse(`${shanghaiDate.format(timestamp)}T10:00:00+08:00`);
  }
  const todayMidnight = Date.parse(`${shanghaiDate.format(timestamp)}T00:00:00+08:00`);
  const tomorrowNoon = todayMidnight + 36 * 3600_000;
  return Date.parse(`${shanghaiDate.format(tomorrowNoon)}T10:00:00+08:00`);
}

export function isWorkbookEdit(event) {
  const payload = event?.event ?? event;
  return (event?.header?.event_type ?? event?.type) === workbookEditType &&
    payload?.file_type === 'sheet' && payload.file_token === workbookToken;
}

export function wakeWorkbook(reason = '飞书推送登记表编辑', {
  now = Date.now,
  enforceQuietHours = true,
  skipWhenBatchActive = true,
  workerPath = defaultWorkerPath,
} = {}) {
  if (enforceQuietHours && isXingtuQuietHours(now())) {
    return Promise.resolve({ skipped: '夜间休眠时段（00:00–10:00）' });
  }
  if (skipWhenBatchActive && isActiveBatchWorker(workerPath)) {
    return Promise.resolve({ skipped: '星图后台批次正在运行，本轮内自动接单并在收尾后补查' });
  }
  const call = resolveCommandInvocation(executable('scheduler'), ['run', workbookRefreshRule, '--reason', reason]);
  return execute(call.file, call.args, { timeout: 12000, ...(call.shell ? { shell: true } : {}) });
}

export function createWorkbookWakeup({
  wake = wakeWorkbook,
  delay = 1500, retryDelay = 5000, report = error => console.error('星图表格事件唤醒失败', error.message),
} = {}) {
  let timer;
  let running = false;
  let pending = false;

  function schedule(wait) {
    if (timer || running) return;
    timer = setTimeout(flush, wait);
  }

  async function flush() {
    timer = undefined;
    running = true;
    pending = false;
    let nextDelay = delay;
    try {
      await wake();
    } catch (error) {
      report(error);
      pending = true;
      nextDelay = retryDelay;
    } finally {
      running = false;
      if (pending) schedule(nextDelay);
    }
  }

  return () => {
    pending = true;
    schedule(delay);
  };
}
