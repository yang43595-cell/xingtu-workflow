import { spawnSync } from 'node:child_process';
import { readFileSync, renameSync, writeFileSync } from 'node:fs';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { executable } from './config/machine.mjs';
import { accountFor, categoryOf } from './category.mjs';
import { openOrderSpace, orderPages } from './browser.mjs';
import { inspectCreatorTaskBatch, inspectPublicationReview, rejectedWorkStatus } from './creator-post.mjs';
import { captionFor } from './.agents/skills/xingtu-prepare-video/scripts/editor.mjs';
import {
  findSameRegistration, isPostedPublicationStatus, isPublicationReviewStatus, isRejectedPublicationStatus, originalSheet,
  readSheetTriggers, readSheetTriggersAsync,
  setRejectedPublicationAsync, setReviewedPublicationAsync,
} from './registration.mjs';
import { readPublicationReceipts } from './workflow.mjs';

const auditPath = fileURLToPath(new URL('./.xingtu-local/publication-review.json', import.meta.url));
export const terminalAuditStatus = /^(已完成|已结算|已结束)$/;

export function isConfirmedTerminalAudit(entry) {
  return Boolean(entry?.terminal && (entry.rejected === true || terminalAuditStatus.test(entry.status ?? '')));
}

function readAudit(path) {
  try {
    return JSON.parse(readFileSync(path, 'utf8'));
  } catch (error) {
    if (error.code === 'ENOENT') return {};
    throw error;
  }
}

function saveAudit(path, checks) {
  const temp = `${path}.${process.pid}.tmp`;
  writeFileSync(temp, JSON.stringify(checks), { mode: 0o600 });
  renameSync(temp, path);
}

function synthesizeSheetReviewRecord(row) {
  if (!/^\d+$/.test(row?.taskId ?? '') || !/^\d+$/.test(row?.orderId ?? '') || !/^\d+$/.test(String(row?.videoId ?? ''))) {
    return null;
  }
  let creator;
  try {
    creator = accountFor(row).creator;
  } catch {
    return null;
  }
  const category = categoryOf(row);
  const specified = typeof row.specifiedTitle === 'string' ? row.specifiedTitle.trim() : '';
  let workCaption;
  if (specified) {
    try {
      workCaption = captionFor({ sheetCopy: specified, category });
    } catch {
      workCaption = undefined;
    }
  }
  return {
    identity: {
      sequence: row.sequence,
      videoId: String(row.videoId),
      name: row.name,
      category,
      publicationMode: row.publicationMode,
      taskId: row.taskId,
      sheetId: row.sheetId,
    },
    publication: {
      receipt: {
        taskId: row.taskId,
        orderId: row.orderId,
        videoId: String(row.videoId),
        creator,
        ...(workCaption ? { workCaption } : {}),
      },
    },
  };
}

export function collectDuePublicationReviews(records, rows, checks, now, { target, forceAll = false } = {}) {
  const seenKeys = new Set();
  const candidates = [];
  const shouldReview = (row, check) => {
    if (target && (target.row !== row.row || target.sheetId !== row.sheetId)) return false;
    if (!isPostedPublicationStatus(row.status) && !(target && isRejectedPublicationStatus(row.status))) return false;
    if (target) return true;
    // A historical terminal observation may predate audit writeback.
    const needsWriteback = isPublicationReviewStatus(check?.status) && check.status !== row.status;
    if (isConfirmedTerminalAudit(check) && !needsWriteback) return false;
    return forceAll || !(check?.nextAt > now);
  };

  for (const record of records.slice().reverse()) {
    const { receipt } = record.publication;
    let row;
    try {
      row = findSameRegistration(rows, record.identity);
    } catch {
      continue;
    }
    if (row.taskId !== receipt.taskId || row.orderId !== receipt.orderId ||
        String(row.videoId) !== receipt.videoId || accountFor(record.identity).creator !== receipt.creator) continue;
    const key = `${row.sheetId}:${receipt.orderId}`;
    seenKeys.add(key);
    if (!shouldReview(row, checks[key])) continue;
    candidates.push({ key, record, row });
  }

  // Fallback for historical or manually-submitted '已投稿' sheet rows without hot/archived local receipts.
  for (const row of rows) {
    if (!/^\d+$/.test(row?.orderId ?? '')) continue;
    const key = `${row.sheetId}:${row.orderId}`;
    if (seenKeys.has(key)) continue;
    if (!shouldReview(row, checks[key])) continue;
    const synthesized = synthesizeSheetReviewRecord(row);
    if (!synthesized) continue;
    seenKeys.add(key);
    candidates.push({ key, record: synthesized, row });
  }

  return candidates.sort((a, b) => (checks[a.key]?.nextAt ?? 0) - (checks[b.key]?.nextAt ?? 0));
}

export function hasDuePublicationReview() {
  const checks = readAudit(auditPath);
  const now = Date.now();
  const rows = readSheetTriggers();
  return collectDuePublicationReviews(readPublicationReceipts(), rows, checks, now).length > 0;
}

function recordAuditCheck(checks, key, nowMs, { observed, rejectedWritten }) {
  const retrySoon = !observed || rejectedWorkStatus.test(observed.status ?? '') && !observed.reason;
  const settled = terminalAuditStatus.test(observed?.status ?? '');
  const terminal = Boolean(rejectedWritten || settled);
  checks[key] = {
    nextAt: nowMs + (retrySoon ? 5 : 30) * 60 * 1000,
    terminal,
    ...(rejectedWritten ? { rejected: true } : {}),
    ...(observed?.status ? { status: observed.status } : {}),
  };
  return { terminal, settled };
}

async function syncObservedStatus({ record, row }, observed, writeRejected, writeReviewed) {
  const ids = { taskId: row.taskId, orderId: row.orderId };
  if (rejectedWorkStatus.test(observed?.status ?? '') && observed.reason) {
    const updated = await writeRejected(record.identity, { ...ids, reason: observed.reason }, row.status);
    return { tableStatus: updated.status, rejectedWritten: true };
  }
  if (isPublicationReviewStatus(observed?.status) && isPostedPublicationStatus(row.status) && row.status !== observed.status) {
    const updated = await writeReviewed(record.identity, { ...ids, status: observed.status }, row.status);
    return { tableStatus: updated.status, rejectedWritten: false };
  }
  return { rejectedWritten: false };
}

export async function auditPublicationReview({ target, path = auditPath, rows, records = readPublicationReceipts,
  inspect, openOrder = openOrderSpace, inspectPages = inspectPublicationReview, write = setRejectedPublicationAsync,
  writeReviewed = setReviewedPublicationAsync, now = Date.now } = {}) {
  const loadRows = rows ? () => Promise.resolve(rows()) : () => readSheetTriggersAsync();
  const checks = readAudit(path);
  const selected = collectDuePublicationReviews(records(), await loadRows(), checks, now(), { target })[0];
  if (!selected) return { skipped: '没有可核实的投稿记录' };
  const { key, record, row } = selected;
  let reviewSpace;
  try {
    if (!inspect) {
      const parent = accountFor(record.identity).space;
      const spaceName = `星图巡检-${record.identity.category ?? '抛光'}-${record.publication.receipt.orderId}`;
      reviewSpace = await openOrder(spaceName, parent, { create: true });
      const pages = orderPages(reviewSpace);
      inspect = () => inspectPages(pages, record);
    }
    const observed = await inspect(record);
    const report = { row: row.row, category: row.category, orderId: row.orderId, ...observed };
    const { tableStatus, rejectedWritten } = await syncObservedStatus(selected, observed, write, writeReviewed);
    if (tableStatus) report.tableStatus = tableStatus;
    recordAuditCheck(checks, key, now(), { observed, rejectedWritten });
    saveAudit(path, checks);
    return report;
  } catch (error) {
    checks[key] = { nextAt: now() + 5 * 60 * 1000, terminal: false };
    saveAudit(path, checks);
    throw error;
  } finally {
    await reviewSpace?.finish({ keep: [] });
  }
}

export async function auditPublicationReviewBatch({
  batchSize = 18, forceAll = false, path = auditPath,
  rows, records = readPublicationReceipts,
  openOrder = openOrderSpace, inspectTask = inspectCreatorTaskBatch,
  write = setRejectedPublicationAsync, writeReviewed = setReviewedPublicationAsync, now = Date.now,
} = {}) {
  const loadRows = rows ? () => Promise.resolve(rows()) : () => readSheetTriggersAsync();
  const checks = readAudit(path);
  const due = collectDuePublicationReviews(records(), await loadRows(), checks, now(), { forceAll });
  const selected = Number.isFinite(batchSize) ? due.slice(0, Math.max(1, batchSize)) : due;
  if (!selected.length) return { checked: 0, rejected: 0, settled: 0, remainingDue: 0, skipped: '没有可核实的投稿记录' };

  const byCategory = new Map();
  for (const item of selected) {
    const category = categoryOf(item.record.identity);
    const list = byCategory.get(category) ?? [];
    list.push(item);
    byCategory.set(category, list);
  }

  const updates = [];
  let checkedCount = 0;
  let rejectedCount = 0;
  let settledCount = 0;
  let errorCount = 0;

  await Promise.all([...byCategory.entries()].map(async ([category, items]) => {
    const parent = accountFor(items[0].record.identity).space;
    const spaceName = `星图批量巡检-${category}`;
    let reviewSpace;
    try {
      reviewSpace = await openOrder(spaceName, parent, { create: true });
      const page = await reviewSpace.newPage();
      const byTask = new Map();
      for (const item of items) {
        const tid = item.record.publication.receipt.taskId;
        const group = byTask.get(tid) ?? [];
        group.push(item);
        byTask.set(tid, group);
      }
      for (const [taskId, entries] of byTask) {
        const taskTitle = entries.find(e => e.record.taskTitle)?.record.taskTitle;
        const creator = entries[0].record.publication.receipt.creator;
        try {
          const observedMap = await inspectTask(page, { taskId, taskTitle, creator, entries });
          for (const entry of entries) {
            checkedCount++;
            const observed = observedMap.get(entry.key) ?? null;
            let writeback;
            try {
              writeback = await syncObservedStatus(entry, observed, write, writeReviewed);
            } catch (error) {
              errorCount++;
              checks[entry.key] = { nextAt: now() + 5 * 60 * 1000, terminal: false };
              console.warn(`飞书第 ${entry.row.row} 行审核状态回写待重试：`, error.message);
              continue;
            }
            const { tableStatus, rejectedWritten } = writeback;
            if (rejectedWritten) rejectedCount++;
            if (tableStatus) {
              updates.push({
                category,
                row: entry.row.row,
                orderId: entry.row.orderId,
                tableStatus,
              });
            }
            const { settled } = recordAuditCheck(checks, entry.key, now(), { observed, rejectedWritten });
            if (settled) settledCount++;
          }
          saveAudit(path, checks);
        } catch (error) {
          errorCount += entries.length;
          for (const entry of entries) {
            checks[entry.key] = { nextAt: now() + 5 * 60 * 1000, terminal: false };
          }
          saveAudit(path, checks);
          console.warn(`星图批量巡检 ${category} 任务 ${taskId} 未完成：`, error.message);
        }
      }
    } finally {
      await reviewSpace?.finish({ keep: [] });
    }
  }));

  return {
    checked: checkedCount,
    rejected: rejectedCount,
    settled: settledCount,
    errors: errorCount,
    remainingDue: Math.max(0, due.length - selected.length),
    updates,
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const forceAll = process.argv.includes('--all');
  const batchArg = process.argv.find(arg => arg.startsWith('--batch='));
  const batchSize = forceAll ? Infinity : (batchArg ? Number(batchArg.split('=')[1]) : 18);
  const marker = 'XINGTU_BATCH_AUDIT=';
  const script = `const { auditPublicationReviewBatch } = await import(${JSON.stringify(import.meta.url)});\n` +
    `console.log(${JSON.stringify(marker)} + JSON.stringify(await auditPublicationReviewBatch({ forceAll: ${JSON.stringify(forceAll)}, batchSize: ${forceAll ? 'Infinity' : JSON.stringify(batchSize)} })));`;
  const runner = spawnSync(executable('browser'), ['nodejs', '-e', script], {
    encoding: 'utf8',
    timeout: forceAll ? 600_000 : 120_000,
    maxBuffer: 4 * 1024 * 1024,
  });
  const output = `${runner.stdout ?? ''}\n${runner.stderr ?? ''}`;
  const line = output.split('\n').find(text => text.startsWith(marker));
  if (runner.error || runner.status !== 0 || !line) {
    console.error(runner.error ?? (output.trim() || '星图批量巡检未返回结果'));
    process.exit(1);
  }
  console.log(line.slice(marker.length));
}
