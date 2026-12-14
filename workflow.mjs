import { activeStateDirectory, extractBrandFromArgs } from './config/brand.mjs';
import { sheets } from './config/workbook.mjs';
import { appendFileSync, closeSync, mkdirSync, openSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { randomInt } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { accountFor, categoryOf, categoryTaskTitle, pricingFor, templateFor } from './category.mjs';
import { creatorOrderSpaceFor, customerOrderSpaceFor } from './browser.mjs';
import {
  correctEyeSourceName, correctEyeSourceNameAsync, findSameRegistration,
  isPostedPublicationStatus, isPublicationReviewStatus, isRejectedPublicationStatus, isTriggerSheet, originalSheet, readRegistration, readRegistrationAsync,
  readVideoTitles, readVideoTitlesAsync, registrationName,
  setPendingPublication, setPendingPublicationAsync,
  setRejectedPublication, setRejectedPublicationAsync,
  setSubmittedPublication, setSubmittedPublicationAsync,
  syncRegistrationIds, syncRegistrationIdsAsync, videoIdFrom, waitsForTaskId, sameSheet,
} from './registration.mjs';
import { matchesVideoName, resolveVideo } from './.agents/skills/xingtu-prepare-video/scripts/source.mjs';
import { resolveApiSource } from './source-api.mjs';
import { captionFor, matchesCaption } from './.agents/skills/xingtu-prepare-video/scripts/editor.mjs';

export const stages = ['source-verified', 'form-ready', 'task-published', 'assigned', 'enrolled', 'ordered', 'video-ready'];
const existingStages = ['assigned', 'source-verified', 'enrolled', 'ordered', 'video-ready'];
const externalStages = new Set(['task-published', 'assigned', 'enrolled', 'ordered', 'video-ready']);
const publicationCommands = ['publish-status', 'publish-prepare', 'publish-source', 'publish-editor', 'publish-begin', 'publish-retry', 'publish-record', 'publish-writeback'];
const stateDirectory = activeStateDirectory;
const postedStatus = /^(发布成功|已发布|投稿成功|视频审核中|审核中|平台审核中|审核通过|已投稿|待客户审核|客户确认中|作品审核中|作品已提交|内容已发布|提交成功|待审核|结果公示中|已完成|已结算|已结束)$/;
const terminalPlatformStatus = /^(结果公示中|已完成|已结算|已结束)$/;

function requireCheck(condition, message) {
  if (!condition) throw new Error(message);
}

function numericId(value) {
  return typeof value === 'string' && /^\d+$/.test(value);
}

export function stagesFor(record) {
  return record.identity.publicationMode === '已有星图' ? existingStages : stages;
}

function taskIdFor(record) {
  return record.verifiedOrder?.taskId ??
    (record.identity.publicationMode === '已有星图' ? record.identity.taskId : record.receipts['task-published']?.taskId);
}

function specifiedTitleFor(entry) {
  const title = entry.specifiedTitle ?? '';
  requireCheck(typeof title === 'string' && title.trim().length <= 1000,
    `飞书第 ${entry.row} 行「指定标题」须填入 1000 字以内的文本`);
  return title.trim();
}

const jsonFileCache = new Map();

function readCachedJson(path, fallback) {
  try {
    const info = statSync(path);
    const cached = jsonFileCache.get(path);
    if (cached && cached.mtimeMs === info.mtimeMs && cached.size === info.size) return cached.data;
    const data = JSON.parse(readFileSync(path, 'utf8'));
    jsonFileCache.set(path, { mtimeMs: info.mtimeMs, size: info.size, data });
    return data;
  } catch (error) {
    if (error.code === 'ENOENT') {
      jsonFileCache.delete(path);
      return fallback;
    }
    throw error;
  }
}

function readOrderPageRecords(directory) {
  return readCachedJson(join(directory, 'receipt.json'), {});
}

export function isLocallyCreatedTask(taskId, directory = stateDirectory) {
  if (!numericId(taskId)) return false;
  const state = readOrderPageRecords(directory);
  if ((state.createdTaskIds ?? []).includes(taskId)) return true;
  return [...(state.inProgress ?? []), ...(state.completed ?? [])]
    .some(record => record.receipts?.['task-published']?.taskId === taskId);
}

const textFileCache = new Map();

function readCachedText(path) {
  try {
    const info = statSync(path);
    const cached = textFileCache.get(path);
    if (cached && cached.mtimeMs === info.mtimeMs && cached.size === info.size) return cached.data;
    const data = readFileSync(path, 'utf8');
    textFileCache.set(path, { mtimeMs: info.mtimeMs, size: info.size, data });
    return data;
  } catch (error) {
    if (error.code === 'ENOENT') {
      textFileCache.delete(path);
      return '';
    }
    throw error;
  }
}

export function readPublicationReceipts(directory = stateDirectory) {
  const hot = (readOrderPageRecords(directory).completed ?? []).filter(record => record.publication?.receipt);
  const rawArchive = readCachedText(join(directory, 'receipt-archive.jsonl'));
  if (!rawArchive) return hot;
  const byKey = new Map();
  for (const line of rawArchive.split('\n')) {
    if (!line.trim()) continue;
    try {
      const parsed = JSON.parse(line);
      if (parsed?.publication?.receipt) {
        byKey.set(`${parsed.identity?.sheetId ?? originalSheet}:${parsed.publication.receipt.orderId}`, parsed);
      }
    } catch {
      // Ignore malformed historical line if any.
    }
  }
  for (const record of hot) {
    byKey.set(`${record.identity?.sheetId ?? originalSheet}:${record.publication.receipt.orderId}`, record);
  }
  return [...byKey.values()];
}

export function correctedEyeIdentity(identity, directory = stateDirectory) {
  const sheetId = identity?.sheetId ?? originalSheet;
  if (!isTriggerSheet(sheetId)) return null;
  const state = readOrderPageRecords(directory);
  const matches = [...(state.inProgress ?? []), ...(state.completed ?? [])].filter(record => {
    const item = record.identity;
    const changes = [...(record.nameCorrections ?? []), ...(record.nameCorrectionPending ? [record.nameCorrectionPending] : [])];
    return (item.sheetId ?? originalSheet) === sheetId && item.sequence === identity.sequence &&
      item.videoId === identity.videoId && item.category === identity.category &&
      item.publicationMode === identity.publicationMode && item.taskId === identity.taskId &&
      changes.some(change => (change.from ?? '') === (identity.name ?? '') && change.videoId === identity.videoId);
  });
  if (matches.length !== 1) return null;
  const record = matches[0];
  const change = [...(record.nameCorrections ?? []), ...(record.nameCorrectionPending ? [record.nameCorrectionPending] : [])]
    .find(item => (item.from ?? '') === (identity.name ?? '') && item.videoId === identity.videoId);
  return { identity: { ...identity, name: change.name }, pending: Boolean(record.nameCorrectionPending) };
}

export function readOrderPageState(directory = stateDirectory) {
  const state = readOrderPageRecords(directory);
  const completed = [], active = [];
  let runningTasks = new Set();
  try {
    const queue = JSON.parse(readFileSync(join(directory, 'sheet-trigger.json'), 'utf8'));
    runningTasks = new Set((queue.requests ?? []).filter(item => {
      if (!Number.isInteger(item.pid) || item.pid <= 0) return false;
      try { process.kill(item.pid, 0); return true; } catch (error) { return error.code !== 'ESRCH'; }
    }).flatMap(item => [item.identity?.taskId, item.identity?.videoId && `${item.identity.sheetId}:${item.identity.videoId}`]).filter(Boolean));
  } catch {
    // If the queue cannot be read, retain all in-progress pages.
    runningTasks = null;
  }
  for (const record of state.completed ?? []) {
    const receipt = record.publication?.receipt;
    if (numericId(receipt?.taskId) && numericId(receipt.orderId) && receipt.videoId === record.identity.videoId &&
        (postedStatus.test(receipt.platformStatus) || receipt.platformStatus === '平台审核拒绝' && receipt.rejectionReason)) {
      completed.push({ taskId: receipt.taskId, orderId: receipt.orderId,
        customerSpace: customerOrderSpaceFor(record),
        creatorSpace: record.receipts?.['video-ready']?.postingSpace ?? accountFor(record.identity).space,
        ephemeralCreatorSpace: creatorOrderSpaceFor(record),
        editorPage: record.receipts?.['video-ready']?.page });
    } else {
      active.push({ taskId: taskIdFor(record) ?? record.identity.taskId, orderId: record.receipts?.['video-ready']?.orderId,
        customerSpace: customerOrderSpaceFor(record),
        editorPage: record.receipts?.['video-ready']?.page,
        creatorSpace: record.receipts?.['video-ready']?.postingSpace ?? accountFor(record.identity).space,
        ephemeralCreatorSpace: creatorOrderSpaceFor(record) });
    }
  }
  for (const record of state.inProgress ?? (state.active ? [state.active] : [])) {
    active.push({ taskId: taskIdFor(record) ?? record.identity.taskId,
      orderId: record.pending?.attempt?.orderId ?? record.identity.orderId,
      customerSpace: customerOrderSpaceFor(record),
      editorPage: record.pending?.attempt?.page,
      creatorSpace: record.pending?.attempt?.postingSpace ?? accountFor(record.identity).space,
      ephemeralCreatorSpace: creatorOrderSpaceFor(record),
      reclaimable: Boolean(runningTasks && !record.pending && !record.publication?.pending &&
        !runningTasks.has(taskIdFor(record) ?? record.identity.taskId) &&
        !runningTasks.has(`${record.identity.sheetId}:${record.identity.videoId}`)) });
  }
  const published = [...(state.completed ?? []), ...(state.inProgress ?? (state.active ? [state.active] : []))]
    .filter(record => numericId(record.receipts?.['task-published']?.taskId))
    .map(record => ({ taskId: record.receipts['task-published'].taskId,
      space: record.receipts['form-ready']?.customerSpace ?? customerOrderSpaceFor(record),
      orderKey: record.receipts['form-ready']?.orderKey, fingerprint: record.receipts['form-ready']?.fingerprint }));
  return { completed, active, published };
}

function validateReceipt(stage, receipt, record, resolveSource) {
  requireCheck(receipt && typeof receipt === 'object' && !Array.isArray(receipt), '请提供页面回执');
  const taskId = taskIdFor(record);
  const { creator } = accountFor(record.identity);
  switch (stage) {
    case 'source-verified': {
      requireCheck(receipt.videoId === record.identity.videoId, '红魔方成片 ID 与选中的飞书行不符');
      if (receipt.apiFile) {
        requireCheck(receipt.uniqueId === true && typeof receipt.redMagicName === 'string' &&
          registrationName(receipt.redMagicName) === registrationName(record.identity.name),
        'API 原片需要红魔方唯一成片 ID 和匹配的名称');
        return { ...receipt, ...resolveApiSource(receipt) };
      }
      if (receipt.apiMedia) {
        requireCheck(receipt.uniqueId === true && typeof receipt.redMagicName === 'string' &&
          registrationName(receipt.redMagicName) === registrationName(record.identity.name) &&
          typeof receipt.apiMedia.url === 'string' && /^https?:\/\//.test(receipt.apiMedia.url) &&
          ['.mp4', '.mov'].includes(receipt.apiMedia.extension) &&
          Number.isSafeInteger(receipt.apiMedia.bytes) && receipt.apiMedia.bytes >= 16,
        'API 原片预检需要红魔方唯一成片 ID、匹配名称与有效原片地址');
        return receipt;
      }
      if (receipt.copiedPath) {
        const file = resolveSource(receipt.videoId, receipt.copiedPath);
        return { videoId: receipt.videoId, copiedPath: receipt.copiedPath, ...file };
      }
      requireCheck(typeof receipt.redMagicName === 'string' &&
        registrationName(receipt.redMagicName) === registrationName(record.identity.name) &&
        typeof receipt.sDrivePath === 'string' && typeof receipt.evidence === 'string' && receipt.evidence.trim(),
      '剪贴板未取得路径时，需要红魔方同名同 ID 和 S 盘文件证据');
      const file = resolveSource(receipt.videoId, receipt.sDrivePath);
      return { videoId: receipt.videoId, sDrivePath: receipt.sDrivePath, redMagicName: receipt.redMagicName,
        evidence: receipt.evidence, ...file };
    }
    case 'form-ready': {
      const pricing = pricingFor(record.identity);
      requireCheck(receipt.name === record.taskTitle && (
        receipt.status === 'prepared' &&
        receipt.states?.budget === String(pricing.budget) && receipt.states.quotedPrices?.length === 2 &&
        receipt.states.quotedPrices.every(verified => verified === true) ||
        receipt.status === 'existing-task' && numericId(receipt.taskId) && receipt.budget === pricing.budget &&
        receipt.minimum === pricing.price && receipt.maximum === pricing.maxPrice), '填表或已有任务回执的名称、预算或报价不符');
      break;
    }
    case 'task-published': {
      const existingTaskId = record.receipts['form-ready']?.taskId;
      requireCheck(receipt.title === record.taskTitle && numericId(receipt.taskId) && receipt.status === '已发布',
        '需要同名星图任务的发布回执与任务 ID');
      requireCheck(!existingTaskId || existingTaskId === receipt.taskId, '发布回执与已有星图任务 ID 不符');
      break;
    }
    case 'assigned':
      requireCheck(receipt.taskId === taskId && receipt.creator === creator && receipt.status === '已邀约',
        '需要对应任务和达人账号的已邀约回执');
      if (record.identity.publicationMode === '已有星图') {
        requireCheck(typeof receipt.title === 'string' && receipt.title.trim(), '需要从星图详情回读已有任务的实际名称');
      }
      break;
    case 'enrolled': {
      const expectedPrice = pricingFor(record.identity).price;
      requireCheck(receipt.taskId === taskId && receipt.creator === creator && receipt.price === expectedPrice &&
        receipt.status === '已报名', `需要对应任务和达人的 ${expectedPrice} 元报名回执`);
      break;
    }
    case 'ordered': {
      const expectedPrice = pricingFor(record.identity).price;
      requireCheck(receipt.taskId === taskId && receipt.creator === creator && receipt.price === expectedPrice &&
        /^\d{4}-\d{2}-\d{2}$/.test(receipt.deliveryDate) && receipt.status === '已下单',
        '需要目标行的已下单回执、报价和实际交付截止日');
      break;
    }
    case 'video-ready': {
      const expectedCaption = record.videoTitle?.source === 'specified' ?
        captionFor({ sheetCopy: record.videoTitle.title, category: categoryOf(record.identity) }) : receipt.editor?.caption;
      requireCheck(receipt.taskId === taskId && receipt.videoId === record.identity.videoId &&
        ['uploaded', 'reused'].includes(receipt.uploadMode) && receipt.publishEnabled === true &&
        (!record.pending?.attempt?.orderId || receipt.orderId === record.pending.attempt.orderId) &&
        numericId(receipt.orderId) && receipt.editor?.orderId === receipt.orderId &&
        receipt.editor?.taskTitle === record.taskTitle && receipt.editor?.creator === creator &&
        receipt.editor?.outcome === 'prepared-for-review' && record.videoTitle?.title &&
        receipt.editor.sheetCopy === record.videoTitle.title && matchesCaption(receipt.editor, expectedCaption) &&
        Number.isFinite(receipt.editor.duration) && receipt.editor.duration > 0 &&
        receipt.editor.width > 0 && receipt.editor.height > 0, '需要对应订单、成片、空白标题、Sheet2 简介和已确认话题的编辑器回执');
      break;
    }
  }
  return receipt;
}

function isTerminalCompletedRecord(record, reviewChecks) {
  const pub = record?.publication;
  const receipt = pub?.receipt;
  if (!receipt || pub?.pending) return false;
  if (terminalPlatformStatus.test(receipt.platformStatus ?? '')) return true;
  if (receipt.platformStatus === '平台审核拒绝' && Boolean(receipt.rejectionReason)) return true;
  const key = `${record.identity?.sheetId ?? originalSheet}:${receipt.orderId}`;
  return reviewChecks?.[key]?.terminal === true;
}

export function createWorkflow({
  directory = stateDirectory, sheetId,
  readRows, readRowsAsync,
  markReady, markReadyAsync,
  markSubmitted, markSubmittedAsync,
  syncIds, syncIdsAsync,
  markRejected, markRejectedAsync,
  resolveSource = resolveVideo,
  readTitles, readTitlesAsync,
  correctName, correctNameAsync,
  hotTerminalLimit = 20,
} = {}) {
  const syncReadRows = readRows ?? ((recordSheet = sheetId) => readRegistration(recordSheet));
  const asyncReadRows = readRowsAsync ?? (readRows
    ? (recordSheet = sheetId) => Promise.resolve(readRows(recordSheet))
    : (recordSheet = sheetId) => readRegistrationAsync(recordSheet));
  const syncMarkReady = markReady ?? setPendingPublication;
  const asyncMarkReady = markReadyAsync ?? (markReady
    ? identity => Promise.resolve(markReady(identity))
    : setPendingPublicationAsync);
  const syncMarkSubmitted = markSubmitted ?? setSubmittedPublication;
  const asyncMarkSubmitted = markSubmittedAsync ?? (markSubmitted
    ? (identity, expected) => Promise.resolve(markSubmitted(identity, expected))
    : setSubmittedPublicationAsync);
  const syncSyncIds = syncIds ?? syncRegistrationIds;
  const asyncSyncIds = syncIdsAsync ?? (syncIds
    ? (...args) => Promise.resolve(syncIds(...args))
    : syncRegistrationIdsAsync);
  const syncMarkRejected = markRejected ?? setRejectedPublication;
  const asyncMarkRejected = markRejectedAsync ?? (markRejected
    ? (...args) => Promise.resolve(markRejected(...args))
    : setRejectedPublicationAsync);
  const syncReadTitles = readTitles ?? readVideoTitles;
  const asyncReadTitles = readTitlesAsync ?? (readTitles
    ? category => Promise.resolve(readTitles(category))
    : readVideoTitlesAsync);
  const syncCorrectName = correctName ?? correctEyeSourceName;
  const asyncCorrectName = correctNameAsync ?? (correctName
    ? (...args) => Promise.resolve(correctName(...args))
    : correctEyeSourceNameAsync);

  const statePath = join(directory, 'receipt.json');
  const archivePath = join(directory, 'receipt-archive.jsonl');
  const reviewPath = join(directory, 'publication-review.json');
  const lockPath = join(directory, 'lock');

  function readState() {
    try {
      const { active, ...state } = JSON.parse(readFileSync(statePath, 'utf8'));
      return { ...state, inProgress: state.inProgress ?? (active ? [active] : []), completed: state.completed ?? [] };
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
      return { inProgress: [], completed: [] };
    }
  }

  function compactCompleted(state) {
    if (!Number.isInteger(hotTerminalLimit) || hotTerminalLimit < 0) return;
    const completed = state.completed ?? [];
    if (completed.length <= hotTerminalLimit) return;
    const reviewChecks = readCachedJson(reviewPath, {});
    const terminalIndices = [];
    for (let i = 0; i < completed.length; i++) {
      if (isTerminalCompletedRecord(completed[i], reviewChecks)) terminalIndices.push(i);
    }
    if (terminalIndices.length <= hotTerminalLimit) return;
    const toArchiveSet = new Set(terminalIndices.slice(0, terminalIndices.length - hotTerminalLimit));
    const archived = [];
    const retained = [];
    for (let i = 0; i < completed.length; i++) {
      if (toArchiveSet.has(i)) archived.push(completed[i]);
      else retained.push(completed[i]);
    }
    if (!archived.length) return;
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    appendFileSync(archivePath, archived.map(item => JSON.stringify(item)).join('\n') + '\n', { mode: 0o600 });
    const recentTitles = [...(state.recentTitles ?? [])];
    const createdTaskIds = [...(state.createdTaskIds ?? [])];
    for (const item of archived) {
      if (item.videoTitle?.title) {
        recentTitles.push({ category: categoryOf(item.identity), title: item.videoTitle.title });
      }
      const createdId = item.receipts?.['task-published']?.taskId;
      if (numericId(createdId) && !createdTaskIds.includes(createdId)) createdTaskIds.push(createdId);
    }
    if (recentTitles.length) state.recentTitles = recentTitles.slice(-120);
    if (createdTaskIds.length) state.createdTaskIds = createdTaskIds.slice(-300);
    state.completed = retained;
  }

  function saveState(state) {
    compactCompleted(state);
    const temporary = `${statePath}.${process.pid}.tmp`;
    writeFileSync(temporary, JSON.stringify(state) + '\n', { mode: 0o600 });
    renameSync(temporary, statePath);
  }

  function recoverNameCorrections(state, records) {
    for (const record of records) {
      const change = record.nameCorrectionPending;
      if (!change) continue;
      syncCorrectName(record.identity, change.name);
      record.identity.name = change.name;
      if (record.identity.publicationMode !== '已有星图') {
        record.taskTitle = categoryTaskTitle(record.identity);
      }
      record.nameCorrections ??= [];
      record.nameCorrections.push(change);
      delete record.nameCorrectionPending;
      saveState(state);
    }
  }

  async function recoverNameCorrectionsAsync(state, records) {
    for (const record of records) {
      const change = record.nameCorrectionPending;
      if (!change) continue;
      await asyncCorrectName(record.identity, change.name);
      record.identity.name = change.name;
      if (record.identity.publicationMode !== '已有星图') {
        record.taskTitle = categoryTaskTitle(record.identity);
      }
      record.nameCorrections ??= [];
      record.nameCorrections.push(change);
      delete record.nameCorrectionPending;
      saveState(state);
    }
  }

  const lockBusyMessage = '已有流程正在写状态，请稍后读 status。若进程意外退出，核对 lock 中进程已结束后清理该锁。';

  function reclaimDeadPidLock(path) {
    try {
      const info = statSync(path);
      if (Date.now() - info.mtimeMs < 1000) return false;
      const raw = readFileSync(path, 'utf8').trim();
      if (!/^\d+$/.test(raw)) return false;
      const pid = Number(raw);
      if (!Number.isSafeInteger(pid) || pid <= 0) return false;
      try {
        process.kill(pid, 0);
        return false;
      } catch (error) {
        if (error.code !== 'ESRCH') return false;
      }
      unlinkSync(path);
      return true;
    } catch {
      return false;
    }
  }

  function lock(path = lockPath) {
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        const fd = openSync(path, 'wx', 0o600);
        writeFileSync(fd, String(process.pid));
        return fd;
      } catch (error) {
        if (error.code !== 'EEXIST') throw error;
        if (attempt === 0 && reclaimDeadPidLock(path)) continue;
        throw new Error(lockBusyMessage);
      }
    }
    throw new Error(lockBusyMessage);
  }

  async function lockAsync(path = lockPath, waitMs = 60000) {
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    const deadline = Date.now() + waitMs;
    while (true) {
      try {
        const fd = openSync(path, 'wx', 0o600);
        writeFileSync(fd, String(process.pid));
        return fd;
      } catch (error) {
        if (error.code !== 'EEXIST') throw error;
        if (reclaimDeadPidLock(path)) continue;
        if (Date.now() >= deadline) throw new Error(lockBusyMessage);
        await delay(20);
      }
    }
  }

  function next(record) {
    const verified = record.verifiedOrder ? ['form-ready', 'task-published', 'assigned', 'enrolled', 'ordered'] : [];
    return stagesFor(record).find(stage => !record.receipts[stage] && !verified.includes(stage)) ?? 'writeback';
  }

  function view(record, row) {
    return { ...record, taskId: taskIdFor(record), row: row?.row ?? record.identity.row, tableStatus: row?.status, aiGenerated: row?.aiGenerated,
      next: next(record), pending: record.pending ?? null };
  }

  function syncRecordIds(record, state) {
    const taskId = taskIdFor(record);
    const orderId = record.receipts['video-ready']?.orderId;
    const synced = syncSyncIds(record.identity, { taskId, orderId }, Boolean(record.sharePending));
    if (record.sharePending) {
      delete record.sharePending;
      saveState(state);
    }
    return synced;
  }

  async function syncRecordIdsAsync(record, state) {
    const taskId = taskIdFor(record);
    const orderId = record.receipts['video-ready']?.orderId;
    const synced = await asyncSyncIds(record.identity, { taskId, orderId }, Boolean(record.sharePending));
    if (record.sharePending) {
      delete record.sharePending;
      saveState(state);
    }
    return synced;
  }

  function syncSavedIds(record) {
    const taskId = taskIdFor(record);
    const orderId = record.receipts['video-ready']?.orderId;
    const shareLock = join(directory, 'share-ids.lock');
    const fd = record.sharePending ? lock(shareLock) : undefined;
    let synced;
    try {
      synced = syncSyncIds(record.identity, { taskId, orderId }, Boolean(record.sharePending));
    } finally {
      if (fd !== undefined) {
        closeSync(fd);
        unlinkSync(shareLock);
      }
    }
    if (record.sharePending) {
      const receiptLock = lock();
      try {
        const latest = readState();
        const saved = [...latest.inProgress, ...latest.completed].find(item => sameIdentity(item.identity, record.identity));
        if (saved?.sharePending && taskIdFor(saved) === taskId) {
          delete saved.sharePending;
          saveState(latest);
        }
      } finally {
        closeSync(receiptLock);
        unlinkSync(lockPath);
      }
    }
    return synced;
  }

  async function syncSavedIdsAsync(record) {
    const taskId = taskIdFor(record);
    const orderId = record.receipts['video-ready']?.orderId;
    const shareLock = join(directory, 'share-ids.lock');
    const fd = record.sharePending ? await lockAsync(shareLock, 90000) : undefined;
    let synced;
    try {
      synced = await asyncSyncIds(record.identity, { taskId, orderId }, Boolean(record.sharePending));
    } finally {
      if (fd !== undefined) {
        closeSync(fd);
        unlinkSync(shareLock);
      }
    }
    if (record.sharePending) {
      const receiptLock = await lockAsync();
      try {
        const latest = readState();
        const saved = [...latest.inProgress, ...latest.completed].find(item => sameIdentity(item.identity, record.identity));
        if (saved?.sharePending && taskIdFor(saved) === taskId) {
          delete saved.sharePending;
          saveState(latest);
        }
      } finally {
        closeSync(receiptLock);
        unlinkSync(lockPath);
      }
    }
    return synced;
  }

  function applySelectedTitle(state, record, entry, pool) {
    const specified = specifiedTitleFor(entry);
    const current = record.videoTitle;
    if (specified) {
      if (current?.source === 'specified' && current.title === specified && current.row === entry.row) return current;
      record.videoTitle = { title: specified, source: 'specified', row: entry.row };
    } else {
      if (current && current.source !== 'specified') return current;
      const category = categoryOf(entry);
      const resolvedPool = pool ?? syncReadTitles(category);
      const allowed = new Set(resolvedPool.map(choice => choice.title));
      const archivedRecent = (state.recentTitles ?? [])
        .filter(item => (!item.category || item.category === category) && allowed.has(item.title))
        .map(item => item.title);
      const hotRecent = state.completed.map(item => item.videoTitle?.title).filter(title => allowed.has(title));
      const previous = [...archivedRecent, ...hotRecent];
      const recent = new Set(previous.slice(-Math.max(1, resolvedPool.length - 1)));
      const fresh = resolvedPool.filter(choice => !recent.has(choice.title));
      const choices = fresh.length ? fresh : resolvedPool;
      record.videoTitle = choices[randomInt(choices.length)];
    }
    saveState(state);
    return record.videoTitle;
  }

  function sameIdentity(a, b) {
    return sameSheet(a, b) && a.sequence === b.sequence && a.videoId === String(b.videoId) && (a.name ?? '') === (b.name ?? '');
  }

  function reconcileBackfilledSequence(state, entry, rows) {
    if (!entry || entry.sequence === null || entry.sequence === undefined) return false;
    const expectedVideo = String(entry.videoId);
    const expectedName = entry.name ?? '';
    if (rows?.some(r => sameSheet(r, entry) && r.sequence === null &&
        String(r.videoId) === expectedVideo && (r.name ?? '') === expectedName)) {
      return false;
    }
    if (!state.completed.some(item => sameIdentity(item.identity, entry))) {
      const candidates = state.completed.filter(item => {
        if (!sameSheet(item.identity, entry) || item.identity.sequence !== null ||
            item.identity.videoId !== expectedVideo || (item.identity.name ?? '') !== expectedName) {
          return false;
        }
        const savedTask = taskIdFor(item) ?? item.identity.taskId;
        const savedOrder = item.receipts?.['video-ready']?.orderId ?? item.publication?.receipt?.orderId;
        return (!entry.taskId || savedTask === entry.taskId) && (!entry.orderId || savedOrder === entry.orderId);
      });
      if (candidates.length === 1) {
        candidates[0].identity.sequence = entry.sequence;
        state.inProgress = state.inProgress.filter(item =>
          !(sameIdentity(item.identity, entry) && !item.receipts?.['video-ready'] && !item.pending));
        return true;
      }
    } else {
      const before = state.inProgress.length;
      state.inProgress = state.inProgress.filter(item =>
        !(sameIdentity(item.identity, entry) && !item.receipts?.['video-ready'] && !item.pending));
      if (state.inProgress.length !== before) return true;
    }
    if (!findInProgress(state, entry)) {
      const candidates = state.inProgress.filter(item =>
        sameSheet(item.identity, entry) && item.identity.sequence === null &&
        item.identity.videoId === expectedVideo && (item.identity.name ?? '') === expectedName &&
        ((item.identity.publicationMode ?? '创建星图') !== '已有星图' || item.identity.taskId === entry.taskId));
      if (candidates.length === 1) {
        candidates[0].identity.sequence = entry.sequence;
        return true;
      }
    }
    return false;
  }

  function findInProgress(state, entry) {
    return state.inProgress.find(record => sameIdentity(record.identity, entry));
  }

  function canReplaceUncommittedExistingTask(record, entry, requestedIdentity) {
    const switchingFromUnpublishedCreate =
      (record?.identity?.publicationMode ?? '创建星图') === '创建星图' &&
      !record?.receipts?.['task-published'];
    const switchingBetweenExistingTasks =
      record?.identity?.publicationMode === '已有星图' &&
      entry?.taskId !== record?.identity?.taskId;
    return Boolean(record && entry &&
      requestedIdentity && requestedIdentity.taskId === entry.taskId &&
      (requestedIdentity.publicationMode ?? '已有星图') === '已有星图' &&
      (switchingFromUnpublishedCreate || switchingBetweenExistingTasks) &&
      (entry.publicationMode ?? '创建星图') === '已有星图' &&
      numericId(entry.taskId) &&
      !entry.status && !entry.orderId &&
      !record.pending && !record.verifiedOrder &&
      !record.receipts?.enrolled && !record.receipts?.ordered && !record.receipts?.['video-ready']);
  }

  function plan(state, requestedRow, requestedIdentity, rows = syncReadRows(requestedIdentity?.sheetId), persist = false) {
    const entry = requestedIdentity ? findSameRegistration(rows, requestedIdentity) :
      requestedRow ? rows.find(row => row.row === requestedRow) :
        rows.find(row => findInProgress(state, row) && (!row.status || row.status === '待发布')) ??
        rows.find(row => !row.status && !waitsForTaskId(row)) ?? rows.find(row => !row.status);
    if (reconcileBackfilledSequence(state, entry, rows) && persist) saveState(state);
    const existingRecord = entry && findInProgress(state, entry);
    const record = existingRecord && canReplaceUncommittedExistingTask(existingRecord, entry, requestedIdentity) ? undefined : existingRecord;
    const finished = entry && state.completed.find(item => sameIdentity(item.identity, entry));
    if (finished?.publication?.receipt || finished && entry.status) {
      return { status: 'already-marked', row: entry.row, tableStatus: entry.status, completed: finished, identity: finished.identity };
    }
    if (record) {
      const current = findSameRegistration(rows, record.identity);
      requireCheck(!current.status || current.status === '待发布' && (next(record) === 'writeback' || numericId(current.orderId)),
        `飞书第 ${current.row} 行状态已变为「${current.status}」`);
      return view(record, current);
    }
    if (!entry) return { status: 'no-pending-row' };
    if (entry.status && !(entry.status === '待发布' && numericId(entry.taskId) && numericId(entry.orderId))) {
      return { status: 'already-marked', row: entry.row, tableStatus: entry.status, completed: null };
    }
    if (waitsForTaskId(entry)) return { status: '等待星图任务 ID', row: entry.row };
    const publicationMode = entry.publicationMode ?? '创建星图';
    requireCheck(['已有星图', '创建星图'].includes(publicationMode), `请为飞书第 ${entry.row} 行选择发布形式`);
    if (publicationMode === '已有星图') {
      requireCheck(numericId(entry.taskId), `飞书第 ${entry.row} 行「已有星图」须提供完整的文本任务 ID`);
    }
    const identity = { ...entry, publicationMode, videoId: videoIdFrom(entry.videoId) };
    findSameRegistration(rows, identity);
    const taskTitle = publicationMode === '已有星图' ? undefined : categoryTaskTitle(entry);
    return view({ identity, taskTitle, receipts: {} }, entry);
  }

  function buildPublicationView(state, row, identity, rows, persist = false) {
    requireCheck(row, '请指定已准备的飞书行号');
    const entry = identity ? findSameRegistration(rows, identity) : rows.find(candidate => candidate.row === row);
    if (reconcileBackfilledSequence(state, entry, rows) && persist) saveState(state);
    const record = entry && state.completed.find(candidate => sameIdentity(candidate.identity, entry));
    requireCheck(record?.receipts['video-ready'] || record?.publication?.receipt, `飞书第 ${row} 行没有可核实的投稿准备回执`);
    const live = findSameRegistration(rows, record.identity);
    const post = record.publication ?? {};
    const ready = record.receipts['video-ready'] ?? post.receipt;
    requireCheck((!live.taskId || live.taskId === ready.taskId) && (!live.orderId || live.orderId === ready.orderId),
      '飞书任务 ID 或订单 ID 与同单回执不符');
    const { creator } = accountFor(record.identity);
    const category = categoryOf(record.identity);
    const declaration = live.aiGenerated === '是' ? 'ai' : live.aiGenerated === '否' ? 'none' : null;
    const context = { row: live.row, tableStatus: live.status, identity: record.identity, sourceReceipt: record.receipts['source-verified'] ?? null,
      taskTitle: record.taskTitle, account: accountFor(record.identity), taskId: ready.taskId,
      orderId: ready.orderId, videoId: ready.videoId, creator, category,
      ...(ready.postingSpace ? { postingSpace: ready.postingSpace } : {}), editorPage: ready.page, editor: ready.editor, declaration, recoveredOrder: Boolean(record.verifiedOrder) };
    const current = () => ({ ...context, videoTitle: record.videoTitle ?? null, pending: post.pending ?? null, receipt: post.receipt ?? null,
      ...(post.retryChecks?.at(-1)?.defaultCover === true ? { reuseDefaultCover: true } : {}),
      next: post.receipt ? isRejectedPublicationStatus(live.status) || isPostedPublicationStatus(live.status) && !post.receipt.rejectionReason ? 'done' : 'publish-writeback' :
        post.pending || isPostedPublicationStatus(live.status) ? 'verify-post' : 'publish-begin' });
    return { record, live, post, ready, creator, category, declaration, current };
  }

  function publication(state, command, row, receipt, identity, rows = syncReadRows(identity?.sheetId), preloadedTitles, persist = false) {
    const { record, live, post, ready, creator, category, declaration, current } = buildPublicationView(state, row, identity, rows, persist);
    if (command === 'publish-status') return current();
    if (command === 'publish-prepare') {
      if (current().next === 'publish-begin' && live.status === '待发布') applySelectedTitle(state, record, live, preloadedTitles);
      return current();
    }
    requireCheck(live.status === '待发布' || isPostedPublicationStatus(live.status) || command === 'publish-writeback' && !live.status && post.receipt,
      `飞书第 ${live.row} 行状态是「${live.status}」`);
    if (command === 'publish-writeback') {
      requireCheck(post.receipt, '先保存同一订单的投稿回执，再回写飞书');
      if (isRejectedPublicationStatus(live.status) || (isPublicationReviewStatus(live.status) || live.status === '已投稿' && record.tableStatus === '已投稿') &&
          !post.receipt.rejectionReason) return current();
      if (record.verifiedOrder || !live.status) syncSyncIds(record.identity, { taskId: ready.taskId, orderId: ready.orderId });
      const updated = post.receipt.rejectionReason ?
        syncMarkRejected(record.identity, { taskId: ready.taskId, orderId: ready.orderId, reason: post.receipt.rejectionReason }, live.status) :
        syncMarkSubmitted(record.identity, live.status);
      requireCheck(post.receipt.rejectionReason ? isRejectedPublicationStatus(updated.status) : updated.status === '已投稿',
        '飞书未回读到对应投稿结果');
      record.row = updated.row;
      record.tableStatus = updated.status;
      saveState(state);
      return { ...current(), row: updated.row, tableStatus: updated.status, next: 'done' };
    }
    requireCheck(!post.receipt, '该行已有投稿回执，请检查回写状态');
    if (command !== 'publish-record') requireCheck(live.status === '待发布', '该行已标为已投稿，请核实平台回执');
    if (command === 'publish-source') {
      requireCheck(!post.pending, '已尝试投稿，先核实平台回执');
      record.receipts['source-verified'] = validateReceipt('source-verified', receipt, record, resolveSource);
      saveState(state);
      return { ...current(), sourceReceipt: record.receipts['source-verified'] };
    }
    if (command === 'publish-editor') {
      requireCheck(!post.pending, '已尝试投稿，先核实平台回执');
      const nextReady = receipt?.editor && typeof receipt.editor === 'object'
        ? { ...ready, ...receipt }
        : { ...ready, editor: receipt };
      record.receipts['video-ready'] = validateReceipt('video-ready', nextReady, record, resolveSource);
      saveState(state);
      return { ...current(), editor: record.receipts['video-ready'].editor, editorPage: record.receipts['video-ready'].page };
    }
    if (command === 'publish-retry') {
      requireCheck(post.pending && receipt?.status === '未提交' && typeof receipt.evidence === 'string' &&
        receipt.evidence.trim(), '请先核实平台显示该订单未投稿');
      post.retryChecks ??= [];
      post.retryChecks.push({ ...post.pending, evidence: receipt.evidence });
      post.pending = null;
    } else {
      requireCheck(receipt && receipt.taskId === ready.taskId && receipt.orderId === ready.orderId &&
        receipt.videoId === ready.videoId, '请核对同一订单和成片');
      if (command === 'publish-begin') {
        requireCheck(!post.pending, '投稿已尝试，请先回读平台状态');
        requireCheck(receipt.defaultCover === true, '提交前请核对平台默认封面');
        const specified = specifiedTitleFor(live);
        requireCheck(specified ? record.videoTitle?.source === 'specified' && record.videoTitle.title === specified :
          record.videoTitle?.source !== 'specified', '飞书「指定标题」已修改，请续跑更新作品简介');
        const expectedCaption = specified ? captionFor({ sheetCopy: specified, category }) : ready.editor?.caption;
        requireCheck(ready.editor?.sheetCopy === record.videoTitle?.title && matchesCaption(ready.editor, expectedCaption),
          '提交前请核对空白标题、作品简介和已生效话题');
        requireCheck(declaration, `请在飞书第 ${live.row} 行「是否含AI生成」填写“是”或“否”`);
        requireCheck(receipt.declaration === declaration, '飞书「是否含AI生成」已修改，请续跑更新自主声明');
        post.pending = { startedAt: new Date().toISOString(), defaultCover: true, declaration };
      } else {
        requireCheck(receipt.defaultCover === true || receipt.defaultCover === null && !post.pending,
          '新投稿需核对默认封面，认领既有投稿可记录封面未知');
        requireCheck(receipt.creator === creator && typeof receipt.platformStatus === 'string' &&
          (postedStatus.test(receipt.platformStatus) && !receipt.rejectionReason ||
            receipt.platformStatus === '平台审核拒绝' && typeof receipt.rejectionReason === 'string' && receipt.rejectionReason.trim()) &&
          typeof receipt.evidence === 'string' && receipt.evidence.trim(), '需要对应订单的平台投稿或审核回执');
        post.receipt = receipt;
        post.pending = null;
      }
    }
    record.publication = post;
    saveState(state);
    return current();
  }

  function preparePublicationWriteback(state, row, identity, rows) {
    const { record, live, post, ready, current } = buildPublicationView(state, row, identity, rows, true);
    requireCheck(live.status === '待发布' || isPostedPublicationStatus(live.status) || !live.status && post.receipt,
      `飞书第 ${live.row} 行状态是「${live.status}」`);
    requireCheck(post.receipt, '先保存同一订单的投稿回执，再回写飞书');
    if (isRejectedPublicationStatus(live.status) || (isPublicationReviewStatus(live.status) || live.status === '已投稿' && record.tableStatus === '已投稿') &&
        !post.receipt.rejectionReason) return { done: current() };
    return {
      baseView: current(),
      recordIdentity: structuredClone(record.identity),
      needSyncIds: Boolean(record.verifiedOrder || !live.status),
      taskId: ready.taskId,
      orderId: ready.orderId,
      rejectionReason: post.receipt.rejectionReason,
      liveStatus: live.status,
    };
  }

  function applyStateTransition(state, command, { row, stage, receipt, identity }, afterSave, snapshot, preloadedTitles) {
    if (command === 'recover-name') {
      requireCheck(identity && isTriggerSheet(identity.sheetId ?? originalSheet), '仅可恢复同一受管投放表登记');
      const records = state.inProgress.filter(record => sameSheet(record.identity, identity) &&
        record.identity.sequence === identity.sequence && record.identity.videoId === identity.videoId &&
        record.identity.category === identity.category && record.identity.publicationMode === identity.publicationMode &&
        record.identity.taskId === identity.taskId && (record.nameCorrectionPending?.from ?? '') === (identity.name ?? ''));
      requireCheck(records.length === 1, '没有唯一待恢复的名称校正');
      recoverNameCorrections(state, records);
      return records[0].identity;
    }
    if (publicationCommands.includes(command)) return publication(state, command, row, receipt, identity, snapshot, preloadedTitles, true);
    if (command === 'sync-ids') {
      requireCheck(row, '请指定要同步 ID 的飞书行号');
      const rows = snapshot ?? syncReadRows(identity?.sheetId);
      const entry = identity ? findSameRegistration(rows, identity) : rows.find(item => item.row === row);
      if (reconcileBackfilledSequence(state, entry, rows)) saveState(state);
      const record = entry && [...state.inProgress, ...state.completed].find(item => sameIdentity(item.identity, entry));
      requireCheck(record && (record.receipts['task-published'] || record.receipts.assigned),
        `飞书第 ${row} 行暂无可同步的星图任务回执`);
      afterSave(record);
      return;
    }
    if (command === 'start') {
      const planned = plan(state, row, identity, snapshot, true);
      if (planned.sharePending) {
        const record = findInProgress(state, planned.identity);
        afterSave(record, true);
      }
      if (!planned.status) {
        const existing = findInProgress(state, planned.identity);
        if (existing && canReplaceUncommittedExistingTask(existing, planned.identity, identity)) {
          state.inProgress = state.inProgress.filter(item =>
            !(sameIdentity(item.identity, planned.identity) && canReplaceUncommittedExistingTask(item, planned.identity, identity)));
        }
        if (!findInProgress(state, planned.identity)) {
          planned.identity.account = accountFor(planned.identity);
          if (planned.identity.publicationMode === '创建星图') templateFor(planned.identity);
          state.inProgress.push({ identity: planned.identity, taskTitle: planned.taskTitle, receipts: {} });
          saveState(state);
        }
      }
      return planned;
    }

    requireCheck(row !== undefined || identity || state.inProgress.length <= 1,
      '有多条未完成记录，请指定飞书行号');
    const rows = snapshot ?? syncReadRows(identity?.sheetId ?? (row === undefined ? state.inProgress[0]?.identity.sheetId : undefined));
    const target = identity ? findSameRegistration(rows, identity) :
      row === undefined ? state.inProgress[0]?.identity : rows.find(entry => entry.row === row);
    if (reconcileBackfilledSequence(state, target, rows)) saveState(state);
    const record = target && findInProgress(state, target);
    requireCheck(record, '该登记行没有可续办的本地记录');
    const current = findSameRegistration(rows, record.identity);
    const expected = next(record);
    if (command === 'reconcile-order') {
      const taskId = taskIdFor(record) ?? current.taskId;
      const { creator } = accountFor(record.identity);
      const expectedPrice = pricingFor(record.identity).price;
      requireCheck(numericId(taskId) && receipt?.taskId === taskId && receipt.videoId === record.identity.videoId &&
        receipt.creator === creator && receipt.price === expectedPrice && /^\d{4}-\d{2}-\d{2}$/.test(receipt.deliveryDate) &&
        receipt.status === '已下单' && typeof receipt.title === 'string' && receipt.title.trim() &&
        (!record.taskTitle || record.taskTitle === receipt.title) && typeof receipt.evidence === 'string' && receipt.evidence.trim(),
      '需要同任务、达人、成片和报价的真实订单证据');
      requireCheck(!receipt.orderId || numericId(receipt.orderId) &&
        (!current.orderId || current.orderId === receipt.orderId), '平台订单 ID 与飞书不符');
      requireCheck(!record.verifiedOrder?.orderId || !receipt.orderId || record.verifiedOrder.orderId === receipt.orderId,
        '同条记录已有不同订单回执');
      const upload = record.pending?.stage === 'video-ready' && record.pending.attempt;
      const matchedUpload = receipt.post && upload?.selected === true && upload.taskId === taskId &&
        upload.videoId === record.identity.videoId && upload.orderId === receipt.orderId && numericId(receipt.post.itemId);
      requireCheck(!record.pending || matchedUpload || ['task-published', 'assigned', 'enrolled', 'ordered'].includes(record.pending.stage),
        '上传已开始，请从同单上传回执续跑');
      requireCheck(!current.status || current.status === '待发布', '该登记行已有最终状态');
      const { post, ...verified } = receipt;
      record.taskTitle = receipt.title;
      record.verifiedOrder = { ...verified, orderId: receipt.orderId ?? current.orderId ?? record.verifiedOrder?.orderId };
      record.pending = null;
      if (post) {
        const confirmedOrderId = current.orderId || (matchedUpload && upload.orderId);
        requireCheck(numericId(confirmedOrderId) && receipt.orderId === confirmedOrderId &&
          post.taskId === taskId && post.orderId === confirmedOrderId && post.videoId === record.identity.videoId &&
          post.creator === creator && post.defaultCover === null && postedStatus.test(post.platformStatus) &&
          typeof post.evidence === 'string' && post.evidence.trim(), '需要飞书同单和平台作品记录的投稿证据');
        if (matchedUpload) record.verifiedOrder.uploadAttempt = upload;
        record.publication = { receipt: post };
        record.row = current.row;
        record.tableStatus = current.status;
        state.inProgress = state.inProgress.filter(item => item !== record);
        state.completed.push(record);
      }
      saveState(state);
      return view(record, current);
    }
    if (command === 'refresh-source') {
      const upgradingPrecheck = Boolean(record.receipts['source-verified']?.apiMedia && !record.receipts['source-verified']?.apiFile);
      requireCheck((row || identity) && (expected === 'video-ready' || upgradingPrecheck) && !record.pending &&
        (!current.status || current.status === '待发布' && record.verifiedOrder),
      '只能在已下单、尚未尝试上传的同一登记行更新成片回执');
      record.receipts['source-verified'] = validateReceipt('source-verified', receipt, record, resolveSource);
      saveState(state);
      return view(record, current);
    }
    if (command === 'video-title') {
      requireCheck((identity || row === current.row) && (!current.status || current.status === '待发布' && record.verifiedOrder),
        '请指定当前正在处理且尚未完成的飞书行');
      return { registrationRow: current.row, ...applySelectedTitle(state, record, current, preloadedTitles) };
    }
    if (command === 'writeback') {
      requireCheck(expected === 'writeback', `先核实 ${expected}，再回写飞书`);
      syncRecordIds(record, state);
      const updated = syncMarkReady(record.identity);
      requireCheck(updated.status === '待发布', '飞书回读暂未显示待发布');
      const completed = { ...record, tableStatus: updated.status, row: updated.row };
      state.completed.push(completed);
      state.inProgress = state.inProgress.filter(item => item !== record);
      saveState(state);
      return { ...completed, taskId: taskIdFor(record), status: '待发布' };
    }
    const earlySource = command === 'record' && stage === 'source-verified' && !record.receipts[stage];
    requireCheck((stage === expected || earlySource) && stages.includes(stage), `下一步是 ${expected}`);
    if (command === 'begin') {
      requireCheck(externalStages.has(stage), `步骤 ${stage} 可以直接记录回执`);
      requireCheck(!record.pending, '该步骤已尝试，请先在平台核对是否成功，确认回执前避免重复提交');
      requireCheck(!current.status || current.status === '待发布' && stage === 'video-ready' && record.verifiedOrder,
        `飞书第 ${current.row} 行状态已变为「${current.status}」`);
      record.pending = { stage, startedAt: new Date().toISOString() };
      if (receipt !== undefined) {
        if (stage === 'ordered') {
          requireCheck(/^\d{4}-\d{2}-\d{2}$/.test(receipt?.deliveryDate ?? ''), '下单尝试须保留实际交付截止日');
          record.pending.attempt = { deliveryDate: receipt.deliveryDate };
        } else if (stage === 'video-ready') {
          requireCheck(numericId(receipt?.orderId) && /^p\d+$/.test(receipt?.page ?? ''), '上传尝试须保留同单订单 ID 和标签页');
          record.pending.attempt = { orderId: receipt.orderId, page: receipt.page, ...(receipt.postingSpace ? { postingSpace: receipt.postingSpace } : {}) };
          if (receipt.source) {
            const { path, bytes, modifiedAt } = receipt.source;
            const source = record.receipts['source-verified'];
            requireCheck(receipt.taskId === taskIdFor(record) && receipt.videoId === record.identity.videoId &&
              typeof path === 'string' && path === source?.path && bytes === source.bytes &&
              Number.isSafeInteger(bytes) && bytes > 0 && Number.isFinite(modifiedAt),
            '上传尝试的任务、成片或同单原片回执不符');
            Object.assign(record.pending.attempt, { taskId: receipt.taskId, videoId: receipt.videoId, source: { path, bytes, modifiedAt } });
          }
        }
      }
    } else if (command === 'upload-selected') {
      const attempt = record.pending?.attempt;
      requireCheck((!current.status || current.status === '待发布' && record.verifiedOrder) &&
        stage === 'video-ready' && record.pending?.stage === stage && attempt?.source &&
        attempt.orderId === receipt?.orderId && attempt.page === receipt.page &&
        attempt.taskId === receipt.taskId && attempt.videoId === receipt.videoId &&
        attempt.source.path === receipt.source?.path && attempt.source.bytes === receipt.source.bytes &&
        attempt.source.modifiedAt === receipt.source.modifiedAt,
      '文件选择回执必须对应同次上传尝试');
      attempt.selected = true;
    } else if (command === 'retry') {
      requireCheck(record.pending?.stage === stage && receipt?.status === '未提交' &&
        typeof receipt.evidence === 'string' && receipt.evidence.trim(), '请先核实平台显示该步骤未提交');
      record.retryChecks ??= [];
      record.retryChecks.push({ ...record.pending, evidence: receipt.evidence });
      record.pending = null;
    } else {
      if (stage === 'source-verified' && receipt?.redMagicName &&
          registrationName(receipt.redMagicName) !== registrationName(record.identity.name)) {
        const sourcePath = receipt.copiedPath || receipt.sDrivePath;
        requireCheck(isTriggerSheet(record.identity.sheetId ?? originalSheet) &&
          receipt.videoId === record.identity.videoId && receipt.uniqueId === true &&
          (receipt.apiFile || receipt.apiMedia || matchesVideoName(receipt.videoId, receipt.redMagicName, sourcePath)),
        receipt.apiFile || receipt.apiMedia ? '名称校正需要红魔方唯一成片 ID 与 API 原片证据'
          : '名称校正需要红魔方同名同 ID 的唯一结果与 S 盘原片证据');
        if (receipt.apiFile) resolveApiSource(receipt);
        else if (!receipt.apiMedia) resolveSource(receipt.videoId, sourcePath);
        record.nameCorrectionPending = { from: record.identity.name, name: receipt.redMagicName,
          videoId: receipt.videoId, evidence: receipt.evidence };
        saveState(state);
        recoverNameCorrections(state, [record]);
      }
      record.receipts[stage] = validateReceipt(stage, receipt, record, resolveSource);
      if (stage === 'task-published') {
        record.sharePending = true;
        const publishedId = record.receipts[stage].taskId;
        state.createdTaskIds = [...new Set([...(state.createdTaskIds ?? []), publishedId])].slice(-300);
      }
      if (stage === 'assigned' && record.identity.publicationMode === '已有星图') record.taskTitle = receipt.title;
      if (!earlySource || record.pending?.stage === stage) record.pending = null;
    }
    saveState(state);
    if (command === 'record' && ['task-published', 'video-ready'].includes(stage)) {
      afterSave(record, false, true);
    }
    return view(record, current);
  }

  const validCommands = ['start', 'recover-name', 'reconcile-order', 'begin', 'upload-selected', 'retry', 'record', 'refresh-source', 'writeback', 'sync-ids', 'video-title', ...publicationCommands];

  function execute(command, options = {}) {
    const { row, identity } = options;
    requireCheck(row === undefined || Number.isInteger(row) && row >= 2, '飞书行号必须是 2 或更大的整数');
    if (command === 'status') return plan(readState(), row, identity);
    if (command === 'publish-status') return publication(readState(), command, row, options.receipt, identity);
    requireCheck(validCommands.includes(command), '未知工作流命令');
    const snapshot = identity?.sheetId && command !== 'recover-name' ? syncReadRows(identity.sheetId) : undefined;
    let deferredSync;
    const fd = lock();
    let result;
    try {
      const state = readState();
      result = applyStateTransition(state, command, options, (record, keepResult = false, wrapError = false) => {
        deferredSync = { record, keepResult, wrapError };
      }, snapshot);
    } finally {
      closeSync(fd);
      unlinkSync(lockPath);
    }
    if (!deferredSync) return result;
    try {
      const synced = syncSavedIds(deferredSync.record);
      return deferredSync.keepResult || deferredSync.wrapError ? result : synced;
    } catch (error) {
      if (deferredSync.wrapError) {
        throw new Error(`平台回执已保存，飞书 ID 同步未通过。核对后运行 sync-ids：${error.message}`, { cause: error });
      }
      throw error;
    }
  }

  async function executeAsync(command, options = {}) {
    const { row, stage, receipt, identity } = options;
    requireCheck(row === undefined || Number.isInteger(row) && row >= 2, '飞书行号必须是 2 或更大的整数');
    const peek = readState();
    const inferredSheet = identity?.sheetId ?? (row === undefined ? peek.inProgress[0]?.identity?.sheetId : undefined);
    if (command === 'status') return plan(peek, row, identity, await asyncReadRows(inferredSheet));
    if (command === 'publish-status') return publication(peek, command, row, receipt, identity, await asyncReadRows(identity?.sheetId));
    requireCheck(validCommands.includes(command), '未知工作流命令');

    const snapshot = command !== 'recover-name' ? await asyncReadRows(inferredSheet) : undefined;
    let preloadedTitles;
    if (command === 'video-title' ||
        command === 'publish-prepare' && buildPublicationView(peek, row, identity, snapshot).current().next === 'publish-begin') {
      const targetEntry = identity
        ? snapshot.find(r => sameSheet(r, identity) && String(r.videoId) === String(identity.videoId) && r.sequence === identity.sequence)
        : row !== undefined ? snapshot.find(r => r.row === row) : snapshot[0];
      if (targetEntry && !(targetEntry.specifiedTitle ?? '').trim()) {
        preloadedTitles = await asyncReadTitles(categoryOf(targetEntry));
      }
    }

    let deferredSync;
    let deferredWriteback;
    let deferredPublishWriteback;
    const fd = await lockAsync();
    let result;
    try {
      const state = readState();
      if (command === 'recover-name') {
        requireCheck(identity && isTriggerSheet(identity.sheetId ?? originalSheet), '仅可恢复同一受管投放表登记');
        const records = state.inProgress.filter(record => sameSheet(record.identity, identity) &&
          record.identity.sequence === identity.sequence && record.identity.videoId === identity.videoId &&
          record.identity.category === identity.category && record.identity.publicationMode === identity.publicationMode &&
          record.identity.taskId === identity.taskId && (record.nameCorrectionPending?.from ?? '') === (identity.name ?? ''));
        requireCheck(records.length === 1, '没有唯一待恢复的名称校正');
        await recoverNameCorrectionsAsync(state, records);
        return records[0].identity;
      }
      if (command === 'publish-writeback') {
        const prepared = preparePublicationWriteback(state, row, identity, snapshot);
        if (prepared.done) return prepared.done;
        deferredPublishWriteback = prepared;
      } else if (command === 'writeback') {
        requireCheck(row !== undefined || identity || state.inProgress.length <= 1, '有多条未完成记录，请指定飞书行号');
        const target = identity ? findSameRegistration(snapshot, identity) :
          row === undefined ? state.inProgress[0]?.identity : snapshot.find(entry => entry.row === row);
        if (reconcileBackfilledSequence(state, target, snapshot)) saveState(state);
        const record = target && findInProgress(state, target);
        requireCheck(record, '该登记行没有可续办的本地记录');
        findSameRegistration(snapshot, record.identity);
        const expected = next(record);
        requireCheck(expected === 'writeback', `先核实 ${expected}，再回写飞书`);
        deferredWriteback = structuredClone(record);
      } else if (command === 'record' && stage === 'source-verified' && receipt?.redMagicName) {
        const target = identity ? findSameRegistration(snapshot, identity) :
          row === undefined ? state.inProgress[0]?.identity : snapshot.find(entry => entry.row === row);
        if (reconcileBackfilledSequence(state, target, snapshot)) saveState(state);
        const record = target && findInProgress(state, target);
        if (record && registrationName(receipt.redMagicName) !== registrationName(record.identity.name)) {
          const sourcePath = receipt.copiedPath || receipt.sDrivePath;
          requireCheck(isTriggerSheet(record.identity.sheetId ?? originalSheet) &&
            receipt.videoId === record.identity.videoId && receipt.uniqueId === true &&
            (receipt.apiFile || receipt.apiMedia || matchesVideoName(receipt.videoId, receipt.redMagicName, sourcePath)),
          receipt.apiFile || receipt.apiMedia ? '名称校正需要红魔方唯一成片 ID 与 API 原片证据'
            : '名称校正需要红魔方同名同 ID 的唯一结果与 S 盘原片证据');
          if (receipt.apiFile) resolveApiSource(receipt);
          else if (!receipt.apiMedia) resolveSource(receipt.videoId, sourcePath);
          record.nameCorrectionPending = { from: record.identity.name, name: receipt.redMagicName,
            videoId: receipt.videoId, evidence: receipt.evidence };
          saveState(state);
          await recoverNameCorrectionsAsync(state, [record]);
          const refreshed = await asyncReadRows(record.identity.sheetId);
          result = applyStateTransition(state, command, { ...options, identity: record.identity }, (rec, keep = false, wrap = false) => {
            deferredSync = { record: rec, keepResult: keep, wrapError: wrap };
          }, refreshed, preloadedTitles);
          return result;
        }
      }
      if (!deferredWriteback && !deferredPublishWriteback) {
        result = applyStateTransition(state, command, options, (record, keepResult = false, wrapError = false) => {
          deferredSync = { record, keepResult, wrapError };
        }, snapshot, preloadedTitles);
      }
    } finally {
      closeSync(fd);
      unlinkSync(lockPath);
    }
    if (deferredPublishWriteback) {
      const { baseView, recordIdentity, needSyncIds, taskId, orderId, rejectionReason, liveStatus } = deferredPublishWriteback;
      if (needSyncIds) await asyncSyncIds(recordIdentity, { taskId, orderId });
      const updated = rejectionReason ?
        await asyncMarkRejected(recordIdentity, { taskId, orderId, reason: rejectionReason }, liveStatus) :
        await asyncMarkSubmitted(recordIdentity, liveStatus);
      requireCheck(rejectionReason ? isRejectedPublicationStatus(updated.status) : updated.status === '已投稿',
        '飞书未回读到对应投稿结果');
      const commitFd = await lockAsync();
      try {
        const latest = readState();
        const target = [...latest.completed, ...latest.inProgress].find(item => sameIdentity(item.identity, recordIdentity));
        if (target) {
          target.row = updated.row;
          target.tableStatus = updated.status;
          saveState(latest);
        }
      } finally {
        closeSync(commitFd);
        unlinkSync(lockPath);
      }
      return { ...baseView, row: updated.row, tableStatus: updated.status, next: 'done' };
    }
    if (deferredWriteback) {
      await syncSavedIdsAsync(deferredWriteback);
      const updated = await asyncMarkReady(deferredWriteback.identity);
      requireCheck(updated.status === '待发布', '飞书回读暂未显示待发布');
      const commitFd = await lockAsync();
      try {
        const latest = readState();
        const liveRecord = findInProgress(latest, deferredWriteback.identity);
        if (liveRecord) {
          const completed = { ...liveRecord, tableStatus: updated.status, row: updated.row };
          latest.completed.push(completed);
          latest.inProgress = latest.inProgress.filter(item => item !== liveRecord);
          saveState(latest);
          return { ...completed, taskId: taskIdFor(liveRecord), status: '待发布' };
        }
        const existing = latest.completed.find(item => sameIdentity(item.identity, deferredWriteback.identity));
        return { ...(existing ?? deferredWriteback), taskId: taskIdFor(existing ?? deferredWriteback), status: '待发布' };
      } finally {
        closeSync(commitFd);
        unlinkSync(lockPath);
      }
    }
    if (!deferredSync) return result;
    try {
      const synced = await syncSavedIdsAsync(deferredSync.record);
      return deferredSync.keepResult || deferredSync.wrapError ? result : synced;
    } catch (error) {
      if (deferredSync.wrapError) {
        throw new Error(`平台回执已保存，飞书 ID 同步未通过。核对后运行 sync-ids：${error.message}`, { cause: error });
      }
      throw error;
    }
  }

  const isAsync = !readRows || Boolean(
    readRowsAsync || markReadyAsync || markSubmittedAsync ||
    syncIdsAsync || markRejectedAsync || readTitlesAsync || correctNameAsync
  );

  return { execute, executeAsync, isAsync, directory };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [command, argument, payload, rowArgument] = extractBrandFromArgs(process.argv.slice(2)).argv;
  const rowFirst = ['status', 'start', 'refresh-source', 'sync-ids', 'video-title', 'writeback', ...publicationCommands].includes(command);
  const rowValue = rowFirst ? argument : rowArgument;
  try {
    const result = createWorkflow({ sheetId: process.env.XINGTU_SHEET_ID }).execute(command ?? 'status', {
      row: rowValue === undefined ? undefined : Number(rowValue),
      stage: rowFirst ? undefined : argument, receipt: payload ? JSON.parse(payload) : undefined,
    });
    console.log(JSON.stringify(result));
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
