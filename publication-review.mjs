import { spawnSync } from 'node:child_process';
import { readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { activeBrandId, activeStateDirectory, extractBrandFromArgs } from './config/brand.mjs';
import { executable, resolveCommandInvocation } from './config/machine.mjs';
import { accountFor, categoryOf, defaultCategory } from './category.mjs';
import { customerSpace, openOrderSpace, orderPages } from './browser.mjs';
import { confirmCustomerTaskDeliveries } from './customer-actions.mjs';
import {
  inspectCreatorTaskBatch, inspectPublicationReview, pendingSubmittedWorkStatus, rejectedWorkStatus,
} from './creator-post.mjs';
import { captionFor } from './.agents/skills/xingtu-prepare-video/scripts/editor.mjs';
import {
  findSameRegistration, isPostedPublicationStatus, isPublicationReviewStatus, isRejectedPublicationStatus, originalSheet,
  readSheetTriggersAsync,
  setRejectedPublicationAsync, setReviewedPublicationAsync,
} from './registration.mjs';
import { readPublicationReceipts } from './workflow.mjs';
import { claimOrderLock } from './order-lock.mjs';

const auditPath = join(activeStateDirectory, 'publication-review.json');
export const terminalAuditStatus = /^(已完成|已结算|已结束)$/;
export const rejectedRecheckIntervalMs = 60 * 60 * 1000;
export const rejectedRecheckWindowMs = 7 * 24 * 60 * 60 * 1000;

function inferredRejectedAt(entry) {
  if (Number.isFinite(entry?.rejectedAt)) return entry.rejectedAt;
  if (Number.isFinite(entry?.nextAt) && entry.nextAt > 30 * 60 * 1000) return entry.nextAt - 30 * 60 * 1000;
  return null;
}

export function isConfirmedTerminalAudit(entry, nowMs = Infinity) {
  if (!entry?.terminal) return false;
  if (terminalAuditStatus.test(entry.status ?? '')) return true;
  if (entry.rejected === true) {
    if (!Number.isFinite(nowMs)) return false;
    const rejectedAt = inferredRejectedAt(entry);
    return rejectedAt !== null && nowMs - rejectedAt >= rejectedRecheckWindowMs;
  }
  return false;
}

function readAudit(path) {
  try {
    return JSON.parse(readFileSync(path, 'utf8'));
  } catch (error) {
    if (error.code === 'ENOENT') return {};
    throw error;
  }
}

function saveAudit(path, checks, touchedKeys = null) {
  let payload = checks;
  if (touchedKeys) {
    const latest = readAudit(path);
    for (const key of touchedKeys) {
      if (Object.hasOwn(checks, key)) latest[key] = checks[key];
    }
    payload = latest;
  }
  const temp = `${path}.${process.pid}.tmp`;
  writeFileSync(temp, JSON.stringify(payload), { mode: 0o600 });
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

export function collectDuePublicationReviews(records, rows, checks, now, { target, forceAll = false, cycle = false, keys } = {}) {
  const seenKeys = new Set();
  const candidates = [];
  const taskCounts = new Map();
  for (const row of rows) {
    if (!/^\d+$/.test(row?.taskId ?? '')) continue;
    let cat;
    try { cat = categoryOf(row); } catch { continue; }
    const taskKey = `${cat}:${row.taskId}`;
    taskCounts.set(taskKey, (taskCounts.get(taskKey) ?? 0) + 1);
  }

  const isSingleTaskOrder = row => {
    if (!/^\d+$/.test(row?.taskId ?? '')) return false;
    try {
      return taskCounts.get(`${categoryOf(row)}:${row.taskId}`) === 1;
    } catch {
      return false;
    }
  };

  const selectedKeys = keys ? new Set(keys) : null;
  const isNewReupload = (record, check) => {
    const receipt = record?.publication?.receipt;
    const itemId = receipt?.itemId;
    return Boolean(itemId && ((check?.reuploadItemId && itemId === check.reuploadItemId) ||
      (record.reuploadHistory?.at(-1)?.awemeId === itemId && check?.workTime &&
        receipt.workPublishedAt > check.workTime)));
  };

  const buildCandidate = (key, record, row) => {
    const check = checks[key];
    const receiptTime = record.publication?.receipt?.workPublishedAt ?? null;
    const knownWorkTime = check?.workTime && (!receiptTime || check.workTime > receiptTime)
      ? check.workTime
      : receiptTime;
    return {
      key,
      record,
      row,
      singleTaskOrder: isSingleTaskOrder(row),
      knownWorkTime,
      verifiedWork: check?.verifiedWork?.itemId === record.publication?.receipt?.itemId ? check?.verifiedWork : null,
      alreadyRejected: isRejectedPublicationStatus(row.status) && !isNewReupload(record, check),
    };
  };

  const shouldReview = (key, row, check, record) => {
    if (selectedKeys && !selectedKeys.has(key)) return false;
    if (target && (target.row !== row.row || target.sheetId !== row.sheetId)) return false;
    const posted = isPostedPublicationStatus(row.status);
    const rejected = isRejectedPublicationStatus(row.status);
    if (!posted && !rejected) return false;
    if (target) return true;
    if (cycle) {
      if (row.status === '已结束' || row.status === '结果公示中') return false;
      if (rejected) return isNewReupload(record, check);
      return true;
    }
    if (posted) {
      // If local audit still carries a stale rejected marker after reupload reset Feishu to '已投稿', re-audit immediately.
      if (check?.rejected && row.status === '已投稿') return true;
      if (row.status === '客户确认中' && !check?.customerConfirmedAt && !check?.confirmationCheckedAt) return true;
      // A historical terminal observation may predate audit writeback.
      const needsWriteback = isPublicationReviewStatus(check?.status) && check.status !== row.status;
      if (Boolean(check?.terminal && terminalAuditStatus.test(check.status ?? '')) && !needsWriteback) return false;
      return forceAll || !(check?.nextAt > now);
    }
    if (forceAll) return true;
    if (isConfirmedTerminalAudit(check, now)) return false;
    const rejectedAt = inferredRejectedAt(check);
    if (rejectedAt !== null && now - rejectedAt >= rejectedRecheckWindowMs) return false;
    return !(check?.nextAt > now);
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
    if (!shouldReview(key, row, checks[key], record)) continue;
    candidates.push(buildCandidate(key, record, row));
  }

  // Fallback for historical or manually-submitted '已投稿' / '被拒绝' sheet rows without hot/archived local receipts.
  for (const row of rows) {
    if (!/^\d+$/.test(row?.orderId ?? '')) continue;
    const key = `${row.sheetId}:${row.orderId}`;
    if (seenKeys.has(key)) continue;
    if (!shouldReview(key, row, checks[key])) continue;
    const synthesized = synthesizeSheetReviewRecord(row);
    if (!synthesized) continue;
    seenKeys.add(key);
    candidates.push(buildCandidate(key, synthesized, row));
  }

  const reviewPriority = candidate => {
    const status = candidate.row.status;
    if (status === '客户确认中' && !checks[candidate.key]?.customerConfirmedAt && !checks[candidate.key]?.confirmationCheckedAt) return 0;
    if (status === '已投稿' || status === '审核通过' || status === '客户确认中') return 1;
    if (isRejectedPublicationStatus(status)) return 3;
    return 2;
  };

  return candidates.sort((a, b) => {
    const aPri = reviewPriority(a);
    const bPri = reviewPriority(b);
    if (aPri !== bPri) return aPri - bPri;
    return (checks[a.key]?.nextAt ?? 0) - (checks[b.key]?.nextAt ?? 0);
  });
}

export async function withPublicationReviewLock(run, directory = activeStateDirectory) {
  const release = claimOrderLock(directory, 'publication-review');
  if (!release) return { skipped: '星图审核巡检正在运行' };
  try {
    return await run();
  } finally {
    release();
  }
}

function recordAuditCheck(checks, key, nowMs, { observed, rejectedWritten, effectiveStatus, customerConfirmed = false, confirmationChecked = false, verifiedWork = null }) {
  const previous = checks[key];
  const observedRejected = rejectedWorkStatus.test(observed?.status ?? '');
  const onSheetRejected = Boolean(rejectedWritten || isRejectedPublicationStatus(effectiveStatus));
  const workTime = observed?.time ?? previous?.workTime;
  const customerConfirmedAt = customerConfirmed ? nowMs : previous?.customerConfirmedAt;
  const confirmationCheckedAt = confirmationChecked ? nowMs : previous?.confirmationCheckedAt;

  if (onSheetRejected && observedRejected && (!previous?.reuploadItemId || observed.reason)) {
    const rejectedAt = rejectedWritten && !isRejectedPublicationStatus(effectiveStatus)
      ? nowMs
      : (inferredRejectedAt(previous) ?? nowMs);
    const windowExpired = nowMs - rejectedAt >= rejectedRecheckWindowMs;
    checks[key] = {
      nextAt: nowMs + rejectedRecheckIntervalMs,
      terminal: windowExpired,
      rejected: true,
      rejectedAt,
      ...(observed?.status ? { status: observed.status } : {}),
      ...(workTime ? { workTime } : {}),
    };
    return { terminal: windowExpired, settled: false };
  }

  const retrySoon = !observed || (observedRejected && !observed.reason && !onSheetRejected);
  const settled = terminalAuditStatus.test(observed?.status ?? '');
  const awaitingPostPublish = Boolean(customerConfirmedAt && !settled &&
    (observed?.status === '客户确认中' || effectiveStatus === '客户确认中'));
  const awaitingConfirmation = confirmationChecked && observed?.status === '客户确认中';
  const cooldownMinutes = awaitingPostPublish ? 2 : (retrySoon || awaitingConfirmation ? 5 : 30);
  checks[key] = {
    nextAt: nowMs + cooldownMinutes * 60 * 1000,
    terminal: settled,
    ...(observed?.status ? { status: observed.status } : {}),
    ...(workTime ? { workTime } : {}),
    ...(previous?.reuploadItemId && (!observed || (observedRejected && !observed.reason)) ? { reuploadItemId: previous.reuploadItemId } : {}),
    ...(customerConfirmedAt ? { customerConfirmedAt } : {}),
    ...(confirmationCheckedAt ? { confirmationCheckedAt } : {}),
    ...(verifiedWork ? { verifiedWork } : {}),
  };
  return { terminal: settled, settled };
}

function recoveredStatusForRejectedRow(observedStatus) {
  if (isPublicationReviewStatus(observedStatus)) return observedStatus;
  if (terminalAuditStatus.test(observedStatus ?? '')) return '已结束';
  if (pendingSubmittedWorkStatus.test(observedStatus ?? '') || /^(视频待发布|待视频发布)$/.test(observedStatus ?? '')) return '已投稿';
  return null;
}

async function syncObservedStatus({ record, row }, observed, writeRejected, writeReviewed) {
  const ids = { taskId: row.taskId, orderId: row.orderId };
  if (rejectedWorkStatus.test(observed?.status ?? '') && observed.reason) {
    const formatted = `被拒绝（${observed.reason.trim()}）`;
    if (row.status === formatted) return { rejectedWritten: false };
    const updated = await writeRejected(record.identity, { ...ids, reason: observed.reason }, row.status);
    return { tableStatus: updated.status, rejectedWritten: true };
  }
  if (isRejectedPublicationStatus(row.status)) {
    const recoveredStatus = recoveredStatusForRejectedRow(observed?.status);
    if (recoveredStatus && row.status !== recoveredStatus) {
      const updated = await writeReviewed(record.identity, { ...ids, status: recoveredStatus }, row.status);
      return { tableStatus: updated.status, rejectedWritten: false, recovered: true };
    }
    return { rejectedWritten: false };
  }
  if (isPublicationReviewStatus(observed?.status) && isPostedPublicationStatus(row.status) && row.status !== observed.status) {
    const updated = await writeReviewed(record.identity, { ...ids, status: observed.status }, row.status);
    return { tableStatus: updated.status, rejectedWritten: false };
  }
  return { rejectedWritten: false };
}

export async function auditPublicationReview({ target, path = auditPath, rows, records = readPublicationReceipts,
  inspect, openOrder = openOrderSpace, inspectPages = inspectPublicationReview, write = setRejectedPublicationAsync,
  writeReviewed = setReviewedPublicationAsync,
  confirmCustomer = (!inspect && openOrder === openOrderSpace ? confirmCustomerTaskDeliveries : null),
  confirmSettleMs = 2500, wait = delay, now = Date.now } = {}) {
  const loadRows = rows ? () => Promise.resolve(rows()) : () => readSheetTriggersAsync();
  const checks = readAudit(path);
  const selected = collectDuePublicationReviews(records(), await loadRows(), checks, now(), { target })[0];
  if (!selected) return { skipped: '没有可核实的投稿记录' };
  const { key, record, row } = selected;
  let reviewSpace;
  try {
    if (!inspect) {
      const parent = accountFor(record.identity).space;
      const spaceName = `星图巡检-${record.identity.category ?? defaultCategory}-${record.publication.receipt.orderId}`;
      reviewSpace = await openOrder(spaceName, parent, { create: true });
      const pages = orderPages(reviewSpace);
      inspect = () => inspectPages(pages, record, {
        singleTaskOrder: selected.singleTaskOrder,
        knownWorkTime: selected.knownWorkTime,
        alreadyRejected: selected.alreadyRejected,
      });
    }
    let observed = await inspect(record);
    let customerConfirmed = false;
    const report = { row: row.row, category: row.category, orderId: row.orderId, ...observed };
    const confirmationChecked = Boolean(confirmCustomer && observed?.status === '客户确认中');
    if (confirmationChecked) {
      const creator = accountFor(record.identity).creator;
      let customerConfirmSpace;
      try {
        customerConfirmSpace = await openOrder(`星图客户确认-${record.publication.receipt.orderId}`, customerSpace, { create: true });
        const customerPage = await customerConfirmSpace.newPage();
        const works = new Map([[creator, { itemId: record.publication.receipt.itemId, time: observed?.time }]]);
        const outcomes = await confirmCustomer(customerPage, { taskId: row.taskId, creators: [creator], works });
        const outcome = outcomes?.get(creator);
        if (outcome?.status === 'commercial-rejected') {
          observed = { ...observed, status: '审核未通过', reason: outcome.reason || '千川预审未通过' };
          Object.assign(report, observed);
        } else if (outcome && ['confirmed', 'already-confirmed'].includes(outcome.status)) {
          customerConfirmed = true;
          if (outcome.status === 'confirmed') report.customerConfirmed = true;
        }
      } catch (error) {
        console.warn(`星图客户侧自动确认订单 ${row.orderId} 未完成：`, error.message);
      } finally {
        await customerConfirmSpace?.finish({ keep: [] });
      }
      if (customerConfirmed) {
        if (confirmSettleMs > 0) await wait(confirmSettleMs);
        const refreshed = await inspect(record);
        if (refreshed) {
          observed = refreshed;
          Object.assign(report, refreshed);
        }
      }
    }
    const { tableStatus, rejectedWritten } = await syncObservedStatus(selected, observed, write, writeReviewed);
    if (tableStatus) report.tableStatus = tableStatus;
    recordAuditCheck(checks, key, now(), {
      observed,
      rejectedWritten,
      effectiveStatus: tableStatus ?? row.status,
      customerConfirmed,
      confirmationChecked,
    });
    saveAudit(path, checks, [key]);
    return report;
  } catch (error) {
    checks[key] = { ...checks[key], nextAt: now() + 5 * 60 * 1000, terminal: false };
    saveAudit(path, checks, [key]);
    throw error;
  } finally {
    await reviewSpace?.finish({ keep: [] });
  }
}

export async function auditPublicationReviewBatch({
  batchSize = 18, forceAll = false, cycle = false, keys, path = auditPath,
  rows, records = readPublicationReceipts,
  openOrder = openOrderSpace, inspectTask = inspectCreatorTaskBatch,
  confirmCustomer = (openOrder === openOrderSpace && inspectTask === inspectCreatorTaskBatch ? confirmCustomerTaskDeliveries : null),
  confirmSettleMs = 2500, wait = delay,
  write = setRejectedPublicationAsync, writeReviewed = setReviewedPublicationAsync, now = Date.now,
} = {}) {
  const loadRows = rows ? () => Promise.resolve(rows()) : () => readSheetTriggersAsync();
  const checks = readAudit(path);
  const due = collectDuePublicationReviews(records(), await loadRows(), checks, now(), { forceAll, cycle, keys });
  const selected = Number.isFinite(batchSize) ? due.slice(0, Math.max(1, batchSize)) : due;
  if (!selected.length) return { checked: 0, confirmed: 0, rejected: 0, settled: 0, remainingDue: 0, skipped: '没有可核实的投稿记录' };

  const updates = [];
  let checkedCount = 0;
  let confirmedCount = 0;
  let rejectedCount = 0;
  let settledCount = 0;
  let errorCount = 0;
  const unreadKeys = [];
  const retryKeys = [];

  const categorySessions = new Map();
  const observedByKey = new Map();
  const inspectedTasks = [];
  const confirmedKeys = new Set();
  const confirmationCheckedKeys = new Set();

  const releases = [];
  let lockedCount = 0;
  try {
    let eligible = selected;
    if (records === readPublicationReceipts) {
      eligible = selected.filter(entry => {
        const release = claimOrderLock(activeStateDirectory, entry.row.sheetId, String(entry.row.videoId));
        if (!release) return false;
        releases.push(release);
        return true;
      });
      const latest = new Map(records().map(record => [
        `${record.identity.sheetId ?? originalSheet}:${record.publication.receipt.orderId}`, record.publication.receipt,
      ]));
      eligible = eligible.filter(entry => {
        const current = latest.get(entry.key);
        const prior = entry.record.publication.receipt;
        return !current || (current.videoId === prior.videoId && current.itemId === prior.itemId &&
          current.workPublishedAt === prior.workPublishedAt);
      });
      lockedCount = selected.length - eligible.length;
      const eligibleKeys = new Set(eligible.map(entry => entry.key));
      retryKeys.push(...selected.filter(entry => !eligibleKeys.has(entry.key)).map(entry => entry.key));
    }
    const byCategory = new Map();
    for (const item of eligible) {
      const category = categoryOf(item.record.identity);
      const list = byCategory.get(category) ?? [];
      list.push(item);
      byCategory.set(category, list);
    }

    await Promise.all([...byCategory.entries()].map(async ([category, items]) => {
      const parent = accountFor(items[0].record.identity).space;
      const spaceName = `星图批量巡检-${category}`;
      const reviewSpace = await openOrder(spaceName, parent, { create: true });
      const byTask = new Map();
      for (const item of items) {
        const tid = item.record.publication.receipt.taskId;
        const group = byTask.get(tid) ?? [];
        group.push(item);
        byTask.set(tid, group);
      }
      categorySessions.set(category, { reviewSpace, page: null, byTask });
      const page = await reviewSpace.newPage();
      categorySessions.get(category).page = page;

      for (const [taskId, entries] of byTask) {
        const taskTitle = entries.find(e => e.record.taskTitle)?.record.taskTitle;
        const creator = entries[0].record.publication.receipt.creator;
        try {
          const observedMap = await inspectTask(page, { taskId, taskTitle, creator, entries });
          for (const entry of entries) {
            const observed = observedMap.get(entry.key);
            const version = entry.record.reuploadHistory?.at(-1);
            const earlierVersion = version?.publishedAt && observed?.time < version.publishedAt;
            observedByKey.set(entry.key, earlierVersion ? null : observed ?? null);
          }
          inspectedTasks.push({ category, taskId, taskTitle, creator, entries });
        } catch (error) {
          errorCount += entries.length;
          retryKeys.push(...entries.map(entry => entry.key));
          const touchedKeys = [];
          for (const entry of entries) {
            touchedKeys.push(entry.key);
            checks[entry.key] = { ...checks[entry.key], nextAt: now() + 5 * 60 * 1000, terminal: false };
          }
          saveAudit(path, checks, touchedKeys);
          console.warn(`星图批量巡检 ${category} 任务 ${taskId} 未完成：`, error.message);
        }
      }
    }));

    if (confirmCustomer) {
      const confirmByTask = new Map();
      for (const group of inspectedTasks) {
        for (const entry of group.entries) {
          const currentStatus = observedByKey.get(entry.key)?.status;
          if (currentStatus !== '客户确认中') continue;
          confirmationCheckedKeys.add(entry.key);
          const list = confirmByTask.get(group.taskId) ?? [];
          list.push({ entry, group });
          confirmByTask.set(group.taskId, list);
        }
      }
      if (confirmByTask.size > 0) {
        const recheckByCategory = new Map();
        let customerConfirmSpace;
        try {
          customerConfirmSpace = await openOrder('星图批量确认-客户', customerSpace, { create: true });
          const customerPage = await customerConfirmSpace.newPage();
          for (const [taskId, items] of confirmByTask) {
            const creators = [...new Set(items.map(({ entry }) => accountFor(entry.record.identity).creator))];
            try {
              const works = new Map(items.map(({ entry }) => {
                const receipt = entry.record.publication.receipt;
                return [receipt.creator, { itemId: receipt.itemId, time: observedByKey.get(entry.key)?.time }];
              }));
              const outcomes = await confirmCustomer(customerPage, { taskId, creators, works });
              for (const { entry, group } of items) {
                const creator = accountFor(entry.record.identity).creator;
                const outcome = outcomes?.get(creator);
                if (outcome?.status === 'commercial-rejected') {
                  const prev = observedByKey.get(entry.key);
                  observedByKey.set(entry.key, {
                    ...prev,
                    verifyCustomerItem: false,
                    status: '审核未通过',
                    reason: outcome.reason || '千川预审未通过',
                  });
                } else if (outcome && ['confirmed', 'already-confirmed'].includes(outcome.status)) {
                  const previous = observedByKey.get(entry.key);
                  if (previous?.verifyCustomerItem) {
                    entry.verifiedWork = { itemId: entry.record.publication.receipt.itemId, caption: previous.caption, time: previous.time };
                    observedByKey.set(entry.key, { ...previous, verifyCustomerItem: false });
                  }
                  confirmedKeys.add(entry.key);
                  if (outcome.status === 'confirmed') confirmedCount++;
                  const taskSet = recheckByCategory.get(group.category) ?? new Set();
                  taskSet.add(taskId);
                  recheckByCategory.set(group.category, taskSet);
                } else if (outcome?.workVerified && observedByKey.get(entry.key)?.verifyCustomerItem) {
                  const previous = observedByKey.get(entry.key);
                  entry.verifiedWork = { itemId: entry.record.publication.receipt.itemId, caption: previous.caption, time: previous.time };
                  observedByKey.set(entry.key, { ...previous, verifyCustomerItem: false });
                }
              }
            } catch (error) {
              console.warn(`星图客户侧自动确认任务 ${taskId} 未完成：`, error.message);
            }
          }
        } finally {
          await customerConfirmSpace?.finish({ keep: [] });
        }

        if (recheckByCategory.size > 0) {
          if (confirmSettleMs > 0) await wait(confirmSettleMs);
          await Promise.all([...recheckByCategory.entries()].map(async ([category, taskIds]) => {
            const session = categorySessions.get(category);
            if (!session?.page) return;
            for (const taskId of taskIds) {
              const entries = session.byTask.get(taskId);
              if (!entries?.length) continue;
              const taskTitle = entries.find(e => e.record.taskTitle)?.record.taskTitle;
              const creator = entries[0].record.publication.receipt.creator;
              try {
                const refreshedMap = await inspectTask(session.page, { taskId, taskTitle, creator, entries });
                for (const entry of entries) {
                  const refreshed = refreshedMap.get(entry.key);
                  if (refreshed && !refreshed.verifyCustomerItem) observedByKey.set(entry.key, refreshed);
                }
              } catch (error) {
                console.warn(`星图客户确认后回读 ${category} 任务 ${taskId} 未完成：`, error.message);
              }
            }
          }));
        }
      }
    }

    for (const { category, entries } of inspectedTasks) {
      const touchedKeys = [];
      for (const entry of entries) {
        checkedCount++;
        touchedKeys.push(entry.key);
        const review = observedByKey.get(entry.key);
        const observed = review?.verifyCustomerItem ? null : review ?? null;
        if (!observed) unreadKeys.push(entry.key);
        let writeback;
        try {
          writeback = await syncObservedStatus(entry, observed, write, writeReviewed);
        } catch (error) {
          errorCount++;
          retryKeys.push(entry.key);
          checks[entry.key] = { ...checks[entry.key], nextAt: now() + 5 * 60 * 1000, terminal: false };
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
        const { settled } = recordAuditCheck(checks, entry.key, now(), {
          observed,
          rejectedWritten,
          effectiveStatus: tableStatus ?? entry.row.status,
          customerConfirmed: confirmedKeys.has(entry.key),
          confirmationChecked: confirmationCheckedKeys.has(entry.key),
          verifiedWork: entry.verifiedWork,
        });
        if (settled) settledCount++;
      }
      saveAudit(path, checks, touchedKeys);
    }
  } finally {
    try {
      await Promise.all([...categorySessions.values()].map(session =>
        session.reviewSpace?.finish({ keep: [] }).catch(() => {})));
    } finally {
      for (const release of releases) release();
    }
  }

  return {
    checked: checkedCount,
    confirmed: confirmedCount,
    rejected: rejectedCount,
    settled: settledCount,
    errors: errorCount,
    ...(cycle ? { unread: unreadKeys.length, retryKeys: [...retryKeys, ...unreadKeys] } : {}),
    remainingDue: Math.max(0, due.length - selected.length + lockedCount),
    updates,
  };
}

const scheduledBatchSize = 6;

export async function runPublicationReviewCycle({ listKeys, runBatch, onBatch = () => {} }) {
  const keys = await listKeys();
  const totals = { planned: keys.length, batches: 0, checked: 0, confirmed: 0, rejected: 0, unread: 0, errors: 0, remaining: 0 };
  const run = async (queue, retry) => {
    const pending = [];
    for (let cursor = 0; cursor < queue.length; cursor += scheduledBatchSize) {
      const batch = queue.slice(cursor, cursor + scheduledBatchSize);
      let report;
      try {
        report = await runBatch(batch);
      } catch (error) {
        report = { errors: batch.length, retryKeys: batch, error: error.message };
      }
      totals.batches++;
      for (const field of ['checked', 'confirmed', 'rejected', 'unread', 'errors']) totals[field] += report[field] ?? 0;
      pending.push(...(report.retryKeys ?? []));
      onBatch({ number: totals.batches, retry, size: batch.length, ...report });
    }
    return pending;
  };
  const pending = await run(keys, false);
  const remaining = await run([...new Set(pending)], true);
  totals.remaining = new Set(remaining).size;
  return totals;
}

function runBrowserPublicationReview(options, timeout) {
  const marker = 'XINGTU_BATCH_AUDIT=';
  const script = `globalThis.__XINGTU_BRAND__ = ${JSON.stringify(activeBrandId)};\n` +
    `const { auditPublicationReviewBatch } = await import(${JSON.stringify(import.meta.url)});\n` +
    `console.log(${JSON.stringify(marker)} + JSON.stringify(await auditPublicationReviewBatch(${JSON.stringify(options)})));`;
  const browserCall = resolveCommandInvocation(executable('browser'), ['nodejs', '-e', script]);
  const runner = spawnSync(browserCall.file, browserCall.args, {
    encoding: 'utf8', env: { ...process.env, XINGTU_BRAND: activeBrandId }, timeout, maxBuffer: 4 * 1024 * 1024,
    ...(browserCall.shell ? { shell: true } : {}),
  });
  const output = `${runner.stdout ?? ''}${runner.stderr ?? ''}`;
  const line = output.split('\n').find(text => text.startsWith(marker));
  if (runner.error || runner.status !== 0 || !line) {
    throw runner.error ?? new Error(output.trim() || '星图批量巡检未返回结果');
  }
  const warnings = runner.stderr?.split('\n').filter(line => line.trim() && !line.startsWith(marker));
  if (warnings?.length) console.warn(warnings.join('\n'));
  return JSON.parse(line.slice(marker.length));
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const cliArgs = extractBrandFromArgs(process.argv.slice(2)).argv;
  const forceAll = cliArgs.includes('--all');
  const batchArg = cliArgs.find(arg => arg.startsWith('--batch='));
  const batchSize = forceAll ? null : (batchArg ? Number(batchArg.split('=')[1]) : 18);
  try {
    const result = await withPublicationReviewLock(() => cliArgs.includes('--scheduled')
      ? runPublicationReviewCycle({
        listKeys: async () => collectDuePublicationReviews(
          readPublicationReceipts(), await readSheetTriggersAsync(), readAudit(auditPath), Date.now(), { cycle: true },
        ).map(entry => entry.key),
        runBatch: keys => runBrowserPublicationReview({ cycle: true, keys, batchSize: scheduledBatchSize }, 180_000),
        onBatch: report => console.log(`巡检批次 ${JSON.stringify(report)}`),
      })
      : runBrowserPublicationReview({ forceAll, batchSize }, forceAll ? 600_000 : 120_000));
    console.log(JSON.stringify(result));
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
