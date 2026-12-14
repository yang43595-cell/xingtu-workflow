import { execFile } from 'node:child_process';
import { randomInt } from 'node:crypto';
import {
  closeSync, existsSync, mkdirSync, openSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { claimOrderLock } from '../../../../order-lock.mjs';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { accountFor, categoryOf } from '../../../../category.mjs';
import { activeBrandId, activeStateDirectory as defaultStateDirectory, extractBrandFromArgs } from '../../../../config/brand.mjs';
import { executable, resolveCommandInvocation } from '../../../../config/machine.mjs';
import { sheets } from '../../../../config/workbook.mjs';
import {
  claimedTrigger, isTransientFeishuError, originalSheet, readSheetTriggersAsync, readVideoTitlesAsync,
  sameSheet, setSubmittedPublicationAsync, syncRegistrationIdsAsync, triggerResults,
  videoIdFrom, writeSheetTriggerAsync,
} from '../../../../registration.mjs';
import { fetchApiSource, removeApiSource, verifyApiSource } from '../../../../source-api.mjs';
import { transcodeStagedVideo } from './transcode.mjs';
import { captionFromReviewRecord } from '../../../../creator-post.mjs';

const execFileAsync = promisify(execFile);
const workerUrl = new URL('./ego-reupload-worker.mjs', import.meta.url).href;
const RESULT_MARKER = 'XINGTU_REUPLOAD_RESULT=';

function check(condition, message) {
  if (!condition) throw new Error(message);
}

function numericId(value) {
  return typeof value === 'string' && /^\d+$/.test(value);
}

export function resolveSheetFilter(sheetOption) {
  if (!sheetOption) return undefined;
  const trimmed = String(sheetOption).trim();
  if (!trimmed) return undefined;
  if (Object.hasOwn(sheets, trimmed)) return sheets[trimmed];
  return trimmed;
}

export function parseCliArgs(rawArgv = process.argv.slice(2)) {
  const argv = extractBrandFromArgs(rawArgv).argv;
  const options = {
    videoId: undefined,
    sheetId: undefined,
    row: undefined,
    caption: undefined,
    prepareOnly: false,
    dryRun: false,
    fromXingtu: false,
    transcode: false,
    dedup: false,
    trimHeadFrames: undefined,
    trimTailFrames: undefined,
    dropCutFrames: undefined,
    maxCuts: undefined,
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--prepare-only' || arg === '--stop-before-publish') {
      options.prepareOnly = true;
    } else if (arg === '--dry-run' || arg === '--inspect') {
      options.dryRun = true;
    } else if (arg === '--from-xingtu') {
      options.fromXingtu = true;
    } else if (arg === '--transcode') {
      options.transcode = true;
    } else if (arg === '--dedup') {
      options.dedup = true;
      options.transcode = true;
    } else if (arg === '--trim-head-frames') {
      options.trimHeadFrames = Number(argv[++i]);
      options.transcode = true;
    } else if (arg.startsWith('--trim-head-frames=')) {
      options.trimHeadFrames = Number(arg.slice('--trim-head-frames='.length));
      options.transcode = true;
    } else if (arg === '--trim-tail-frames') {
      options.trimTailFrames = Number(argv[++i]);
      options.transcode = true;
    } else if (arg.startsWith('--trim-tail-frames=')) {
      options.trimTailFrames = Number(arg.slice('--trim-tail-frames='.length));
      options.transcode = true;
    } else if (arg === '--drop-cut-frames') {
      options.dropCutFrames = Number(argv[++i]);
      options.transcode = true;
    } else if (arg.startsWith('--drop-cut-frames=')) {
      options.dropCutFrames = Number(arg.slice('--drop-cut-frames='.length));
      options.transcode = true;
    } else if (arg === '--max-cuts') {
      options.maxCuts = Number(argv[++i]);
      options.transcode = true;
    } else if (arg.startsWith('--max-cuts=')) {
      options.maxCuts = Number(arg.slice('--max-cuts='.length));
      options.transcode = true;
    } else if (arg === '--video' || arg === '--video-id') {
      options.videoId = argv[++i];
    } else if (arg.startsWith('--video=')) {
      options.videoId = arg.slice('--video='.length);
    } else if (arg === '--sheet') {
      options.sheetId = resolveSheetFilter(argv[++i]);
    } else if (arg.startsWith('--sheet=')) {
      options.sheetId = resolveSheetFilter(arg.slice('--sheet='.length));
    } else if (arg === '--row') {
      options.row = Number(argv[++i]);
    } else if (arg.startsWith('--row=')) {
      options.row = Number(arg.slice('--row='.length));
    } else if (arg === '--caption') {
      options.caption = argv[++i];
    } else if (arg.startsWith('--caption=')) {
      options.caption = arg.slice('--caption='.length);
    } else if (arg === '--help' || arg === '-h') {
      options.help = true;
    } else if (!arg.startsWith('-') && !options.videoId) {
      options.videoId = arg;
    } else {
      throw new Error(`未知参数：${arg}`);
    }
  }
  if (options.row !== undefined) {
    check(Number.isInteger(options.row) && options.row >= 2, '飞书行号必须是大于等于 2 的整数');
  }
  if (options.trimHeadFrames !== undefined) {
    check(Number.isInteger(options.trimHeadFrames) && options.trimHeadFrames >= 0, '--trim-head-frames 须为非负整数');
  }
  if (options.trimTailFrames !== undefined) {
    check(Number.isInteger(options.trimTailFrames) && options.trimTailFrames >= 0, '--trim-tail-frames 须为非负整数');
  }
  if (options.dropCutFrames !== undefined) {
    check(Number.isInteger(options.dropCutFrames) && options.dropCutFrames >= 0, '--drop-cut-frames 须为非负整数');
  }
  if (options.maxCuts !== undefined) {
    check(Number.isInteger(options.maxCuts) && options.maxCuts >= 0, '--max-cuts 须为非负整数');
  }
  return options;
}

async function acquireWorkflowLock(directory, waitMs = 60_000) {
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const lockPath = join(directory, 'lock');
  const deadline = Date.now() + waitMs;
  while (true) {
    try {
      const fd = openSync(lockPath, 'wx', 0o600);
      writeFileSync(fd, String(process.pid));
      return () => {
        try { closeSync(fd); } finally { unlinkSync(lockPath); }
      };
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
      if (Date.now() >= deadline) {
        throw new Error('等待本地回执写锁超时，请确认后台没有卡死进程后重试');
      }
      await delay(30);
    }
  }
}

function readJsonFile(path, fallback) {
  try {
    return JSON.parse(readFileSync(path, 'utf8'));
  } catch (error) {
    if (error.code === 'ENOENT') return fallback;
    throw error;
  }
}

function readArchiveRecords(directory) {
  const archivePath = join(directory, 'receipt-archive.jsonl');
  if (!existsSync(archivePath)) return [];
  const lines = readFileSync(archivePath, 'utf8').split('\n');
  const records = [];
  for (const line of lines) {
    if (!line.trim()) continue;
    try {
      records.push(JSON.parse(line));
    } catch {
      // Ignore malformed historical line if any.
    }
  }
  return records;
}

function matchesOrder(record, liveRow) {
  const publication = record.publication?.receipt;
  const ready = record.receipts?.['video-ready'];
  const recOrder = publication?.orderId ?? ready?.orderId ?? record.identity.orderId;
  const recTask = publication?.taskId ?? ready?.taskId ?? record.receipts?.['task-published']?.taskId ?? record.identity.taskId;
  return numericId(liveRow.orderId) && numericId(liveRow.taskId) &&
    String(recOrder) === String(liveRow.orderId) && String(recTask) === String(liveRow.taskId);
}

export function findHistoricalRecord(state, archivedRecords, liveRow) {
  const candidates = [
    ...(state?.inProgress ?? []).toReversed(),
    ...(state?.completed ?? []).toReversed(),
    ...archivedRecords.toReversed(),
  ].filter(record => record?.identity && sameSheet(record.identity, liveRow));
  const exactOrder = candidates.filter(record => matchesOrder(record, liveRow));
  if (exactOrder.length) {
    // A later reupload in the hot ledger supersedes archived versions of the original ID.
    return exactOrder[0];
  }
  return candidates.find(record => String(record.identity.videoId) === String(liveRow.videoId) &&
    (!numericId(liveRow.orderId) ||
      ![record.publication?.receipt?.orderId, record.receipts?.['video-ready']?.orderId, record.identity.orderId].some(numericId)) &&
    (!record.identity.taskId || !liveRow.taskId || String(record.identity.taskId) === String(liveRow.taskId))) ?? null;
}

export function resolveCaptionChoice({ explicitCaption, liveRow, historicalRecord, titlePool, recentTitles = [] }) {
  if (typeof explicitCaption === 'string' && explicitCaption.trim()) {
    const text = explicitCaption.trim();
    check(text.length <= 1000, '自定义作品简介不能超过 1000 字');
    return { title: text, source: 'cli', explicitCaption: text };
  }
  const specified = typeof liveRow.specifiedTitle === 'string' ? liveRow.specifiedTitle.trim() : '';
  if (specified) {
    check(specified.length <= 1000, `飞书第 ${liveRow.row} 行「指定标题」超过 1000 字`);
    return { title: specified, source: 'specified', row: liveRow.row };
  }
  const savedTitle = historicalRecord?.videoTitle;
  if (savedTitle?.title) {
    return savedTitle;
  }
  const fallbackSaved = historicalRecord?.receipts?.['video-ready']?.editor?.sheetCopy ??
    historicalRecord?.publication?.receipt?.workCaption;
  if (typeof fallbackSaved === 'string' && fallbackSaved.trim()) {
    return { title: fallbackSaved.trim(), source: 'receipt' };
  }
  check(Array.isArray(titlePool) && titlePool.length > 0, `未能取得「${categoryOf(liveRow)}」标题库文案`);
  const allowed = new Set(titlePool.map(item => item.title));
  const used = recentTitles.filter(title => allowed.has(title));
  const recentSet = new Set(used.slice(-Math.max(1, titlePool.length - 1)));
  const fresh = titlePool.filter(choice => !recentSet.has(choice.title));
  const pool = fresh.length ? fresh : titlePool;
  return pool[randomInt(pool.length)];
}

function selectTargetRow(rows, { videoId, sheetId, row, expectedOrder }) {
  check(videoId || (sheetId && (row !== undefined || expectedOrder)), '请提供要重传的红魔方成片 ID（或同时提供 --sheet 与 --row）');
  const targetVideoId = videoId ? videoIdFrom(videoId) : undefined;
  const matched = rows.filter(entry => {
    if (sheetId && !sameSheet(entry, { sheetId })) return false;
    if (row !== undefined && entry.row !== row) return false;
    if (expectedOrder && (String(entry.taskId) !== String(expectedOrder.taskId) ||
        String(entry.orderId) !== String(expectedOrder.orderId))) return false;
    if (targetVideoId && String(entry.videoId) !== targetVideoId) return false;
    return true;
  });
  check(matched.length > 0, `在飞书星图登记表中未找到成片 ${targetVideoId ?? `第 ${row} 行`}`);
  check(
    matched.length === 1,
    `成片 ${targetVideoId} 在飞书匹配到多行（${matched.map(m => `${m.category}第${m.row}行`).join('、')}），请加 --sheet 或 --row 指定`,
  );
  const [rowData] = matched;
  const liveRow = {
    ...rowData,
    videoId: videoIdFrom(rowData.videoId),
    taskId: String(rowData.taskId ?? ''),
    orderId: String(rowData.orderId ?? ''),
  };
  check(numericId(liveRow.taskId), `飞书${liveRow.category}表第 ${liveRow.row} 行缺少有效的星图任务 ID`);
  check(
    ['是', '否', ''].includes(liveRow.aiGenerated ?? ''),
    `飞书${liveRow.category}表第 ${liveRow.row} 行「是否含AI生成」须为“是”或“否”（当前为「${liveRow.aiGenerated}」）`,
  );
  return liveRow;
}

export function applyLedgerReuploadUpdate({
  state, checks, liveRow, updatedRow, historicalRecord, sourceReceipt, selectedTitle, browserResult, dedup = false, transcodeReport, nowMs = Date.now(),
}) {
  const rowNumber = updatedRow?.row ?? liveRow.row;
  const tableStatus = updatedRow?.status ?? '已投稿';
  const category = categoryOf(liveRow);
  const account = accountFor(liveRow);
  const sheetId = liveRow.sheetId ?? originalSheet;

  const baseIdentity = {
    ...(historicalRecord?.identity ?? {}),
    row: rowNumber,
    sequence: liveRow.sequence,
    videoId: String(liveRow.videoId),
    name: liveRow.name,
    category,
    publicationMode: liveRow.publicationMode || historicalRecord?.identity?.publicationMode || '已有星图',
    status: '',
    taskId: browserResult.taskId,
    orderId: browserResult.orderId,
    specifiedTitle: liveRow.specifiedTitle ?? '',
    aiGenerated: liveRow.aiGenerated || '否',
    sheetId,
    account,
  };

  const persistedSource = {
    videoId: String(liveRow.videoId),
    redMagicName: sourceReceipt.redMagicName ?? liveRow.name,
    uniqueId: true,
    ...(sourceReceipt.apiMedia ? { apiMedia: sourceReceipt.apiMedia } : {}),
    bytes: sourceReceipt.bytes ?? sourceReceipt.apiFile?.bytes ?? sourceReceipt.apiMedia?.bytes,
    evidence: '红魔方 OpenAPI 唯一成片 ID 与完整视频原片（重传已核验）',
  };

  const videoReadyReceipt = {
    taskId: browserResult.taskId,
    orderId: browserResult.orderId,
    videoId: String(liveRow.videoId),
    uploadMode: 'uploaded',
    editor: browserResult.editor,
    publishEnabled: true,
    issues: browserResult.coverIssues ?? [],
  };

  const awemeId = browserResult.publishedWork?.awemeId;
  const publishedAt = browserResult.publishedWork?.publishedAt;
  const pubReceipt = {
    taskId: browserResult.taskId,
    orderId: browserResult.orderId,
    videoId: String(liveRow.videoId),
    ...(awemeId ? { itemId: awemeId } : {}),
    creator: browserResult.creator,
    defaultCover: true,
    platformStatus: '平台审核中',
    workCaption: browserResult.editor.caption,
    ...(publishedAt ? { workPublishedAt: publishedAt } : {}),
    evidence: `订单 ${browserResult.orderId} 重传新版成片 ${liveRow.videoId} 并按「${browserResult.declarationLabel}」投稿成功${awemeId ? `（aweme_id ${awemeId}）` : ''}`,
    issues: browserResult.coverIssues ?? [],
  };

  const sameRecord = item => sameSheet(item.identity, liveRow) &&
    (item === historicalRecord || matchesOrder(item, browserResult) ||
      (!item.publication?.receipt?.orderId && !item.receipts?.['video-ready']?.orderId && !item.identity.orderId &&
        String(item.identity.videoId) === String(liveRow.videoId) && item.identity.sequence === liveRow.sequence));
  const nextInProgress = (state.inProgress ?? []).filter(item => !sameRecord(item));
  const completedList = (state.completed ?? []).filter(item => !sameRecord(item));

  const mergedReceipts = {
    ...historicalRecord?.receipts,
    'source-verified': persistedSource,
    'video-ready': videoReadyReceipt,
  };
  const history = historicalRecord?.reuploadHistory ?? [];
  const plan = transcodeReport?.plan;
  const version = (history.at(-1)?.version ?? 0) + 1;
  const historyEntry = {
    version,
    at: new Date(nowMs).toISOString(),
    mode: dedup ? 'dedup' : 'normal',
    videoId: String(liveRow.videoId),
    previousVideoId: historicalRecord?.identity?.videoId != null ? String(historicalRecord.identity.videoId) : null,
    sourceBytes: sourceReceipt.rawBytes ?? persistedSource.bytes ?? null,
    awemeId: awemeId ?? null,
    publishedAt: publishedAt ?? null,
    ...(plan ? { transcode: {
      attemptIndex: plan.attemptIndex, trimHeadFrames: plan.trimHeadFrames, trimTailFrames: plan.trimTailFrames,
      dropCutFrames: plan.dropCutFrames, chosenCuts: plan.chosenCuts, cropRatio: plan.cropRatio,
      targetDuration: plan.targetDuration, outputBytes: transcodeReport.transcodedBytes,
    } } : {}),
  };

  const updatedRecord = {
    ...historicalRecord,
    reuploadHistory: [...history, historyEntry],
    identity: baseIdentity,
    receipts: mergedReceipts,
    pending: null,
    taskTitle: browserResult.taskTitle,
    videoTitle: {
      title: selectedTitle.title,
      ...(selectedTitle.source ? { source: selectedTitle.source } : {}),
      ...(selectedTitle.sheet ? { sheet: selectedTitle.sheet } : {}),
      ...(selectedTitle.row ? { row: selectedTitle.row } : {}),
    },
    tableStatus,
    row: rowNumber,
    publication: {
      pending: null,
      receipt: pubReceipt,
    },
  };

  completedList.push(updatedRecord);

  const nextState = {
    ...state,
    inProgress: nextInProgress,
    completed: completedList,
  };

  const nextChecks = { ...checks };
  nextChecks[`${sheetId}:${browserResult.orderId}`] = {
    nextAt: nowMs + 5 * 60 * 1000,
    terminal: false,
    ...(awemeId ? { reuploadItemId: awemeId } : {}),
  };

  return { nextState, nextChecks, updatedRecord };
}

async function runBrowserWorker(payload, operation, timeout) {
  const script = [
    `globalThis.__XINGTU_BRAND__ = ${JSON.stringify(activeBrandId)};`,
    `const { ${operation} } = await import(${JSON.stringify(workerUrl)});`,
    `const res = await ${operation}(${JSON.stringify(payload)});`,
    `console.log(${JSON.stringify(RESULT_MARKER)} + JSON.stringify(res));`,
  ].join('\n');

  let stdout = '';
  let stderr = '';
  try {
    const browserCall = resolveCommandInvocation(executable('browser'), ['nodejs', '-e', script]);
    const out = await execFileAsync(browserCall.file, browserCall.args, {
      encoding: 'utf8',
      timeout,
      maxBuffer: 8 * 1024 * 1024,
      ...(browserCall.shell ? { shell: true } : {}),
    });
    stdout = out.stdout ?? '';
    stderr = out.stderr ?? '';
  } catch (error) {
    const combined = [error.stdout, error.stderr, error.message].filter(Boolean).join('\n').trim();
    throw new Error(`浏览器重传执行失败：${combined}`, { cause: error });
  }
  const line = `${stdout}\n${stderr}`.split('\n').find(text => text.startsWith(RESULT_MARKER));
  check(line, `浏览器重传未返回结构化回执：${`${stdout}\n${stderr}`.trim()}`);
  return JSON.parse(line.slice(RESULT_MARKER.length));
}

const defaultRunBrowserWorker = payload => runBrowserWorker(payload, 'runBrowserReupload', 10 * 60_000);
export const readReuploadEligibility = payload => runBrowserWorker(payload, 'inspectReuploadEligibility', 45_000);

export function reuploadEligibilityFeedback(review) {
  if (review?.state === 'pending') return `重传未完成（当前版本${review.status}，暂不能重传）`;
  if (review?.state === 'blocked') return `重传未完成（当前版本${review.status}，星图未开放重投入口）`;
  return '重传待核对（未能核实原单最新作品或重投入口）';
}

export async function reuploadVideo(options = {}, deps = {}) {
  const {
    directory = defaultStateDirectory,
    readRows = readSheetTriggersAsync,
    readTitles = readVideoTitlesAsync,
    verifySource = verifyApiSource,
    fetchSource = fetchApiSource,
    removeSource = removeApiSource,
    transcodeVideo = transcodeStagedVideo,
    runBrowser = defaultRunBrowserWorker,
    inspectEligibility = readReuploadEligibility,
    syncIds = syncRegistrationIdsAsync,
    markSubmitted = setSubmittedPublicationAsync,
    writeTrigger = writeSheetTriggerAsync,
    now = Date.now,
  } = deps;

  async function readBeforePublish(read) {
    try { return await read(); }
    catch (error) {
      if (isTransientFeishuError(error) || error instanceof SyntaxError && /JSON/.test(error.message)) {
        error.safeBeforePublish = true;
      }
      throw error;
    }
  }
  const rows = await readBeforePublish(readRows);
  const liveRow = selectTargetRow(rows, options);
  const expected = options.expectedOrder;
  if (options.retryAfter != null && expected) {
    check(String(liveRow.videoId) === String(expected.videoId) && liveRow.name === expected.name &&
      liveRow.aiGenerated === expected.aiGenerated && liveRow.specifiedTitle === expected.specifiedTitle &&
      liveRow.category === expected.category && liveRow.publicationMode === expected.publicationMode &&
      !liveRow.republishAction, '原单素材或重传指令已变化，请重新核对');
  }
  const category = categoryOf(liveRow);
  const account = accountFor(liveRow);
  const sheetId = liveRow.sheetId ?? originalSheet;
  const declaration = liveRow.aiGenerated === '是' ? 'ai' : 'none';

  const statePath = join(directory, 'receipt.json');
  const reviewPath = join(directory, 'publication-review.json');
  const initialState = readJsonFile(statePath, { inProgress: [], completed: [] });
  const archivedRecords = readArchiveRecords(directory);
  let historicalRecord = findHistoricalRecord(initialState, archivedRecords, liveRow);

  const initialOrderId = numericId(liveRow.orderId)
    ? liveRow.orderId
    : (historicalRecord?.publication?.receipt?.orderId ??
       historicalRecord?.receipts?.['video-ready']?.orderId ??
       historicalRecord?.identity?.orderId ?? null);

  check(
    numericId(initialOrderId) || options.fromXingtu,
    `飞书第 ${liveRow.row} 行与本地回执均无抖音订单 ID；请加 --from-xingtu 从巨量星图达人端打开投稿窗口`,
  );

  const releases = [];
  let downloadedSource = null;
  let transcodeReport = null;
  let version;
  let preparing = false;
  try {
    if (!options.dryRun) {
      const keys = [
        ...(numericId(initialOrderId) ? [['douyin-order', String(initialOrderId)]] : []),
        ...[...new Set([liveRow.videoId, historicalRecord?.identity?.videoId].filter(Boolean).map(String))].sort()
          .map(videoId => [sheetId, videoId]),
      ];
      for (const key of keys) {
        const release = claimOrderLock(directory, ...key);
        check(release, `成片 ${liveRow.videoId} 同一原单正在后台办理中，请稍后重试`);
        releases.push(release);
      }
    }
    if (!options.dryRun) {
      historicalRecord = findHistoricalRecord(readJsonFile(statePath, { inProgress: [], completed: [] }), archivedRecords, liveRow);
    }
    const expectedTaskTitle = historicalRecord?.taskTitle ??
      historicalRecord?.receipts?.assigned?.title ??
      historicalRecord?.receipts?.enrolled?.title ??
      historicalRecord?.receipts?.['video-ready']?.editor?.taskTitle ??
      null;

    if (!options.dryRun) {
      const receipt = historicalRecord?.publication?.receipt;
      const lastUpload = historicalRecord?.reuploadHistory?.at(-1);
      if (options.retryAfter && Date.parse(lastUpload?.at) >= options.retryAfter) {
        return { outcome: 'reupload-blocked', stopRetry: true, row: liveRow.row,
          feedback: '重传待核对（已有更新投稿回执，已停止旧请求）' };
      }
      let eligibility;
      if (!receipt || (receipt.taskId === liveRow.taskId && receipt.orderId === initialOrderId)) {
        eligibility = await inspectEligibility({
          spaceName: `星图重传预检-${sheetId}-${initialOrderId ?? liveRow.taskId}`,
          parentSpace: account.space, taskId: liveRow.taskId, taskTitle: expectedTaskTitle, creator: account.creator,
          proof: { orderId: initialOrderId, itemId: receipt?.itemId, time: receipt?.workPublishedAt,
            caption: captionFromReviewRecord(historicalRecord) },
        }).catch(error => {
          if (/登录失效|登录已失效|请重新登录|验证码|滑块|用户控制|under user control|control of this task space/i.test(error.message)) throw error;
          return null;
        });
      }
      if (eligibility?.newerWork) {
        return { outcome: 'reupload-blocked', stopRetry: true, row: liveRow.row, eligibility,
          feedback: '重传待核对（星图已有更新作品，未确认素材版本，已停止自动重投）' };
      }
      if (options.isRetry && /^(结果公示中|已发布|已完成发布|已完成|已结算|已结束|已删除)$/.test(eligibility?.status)) {
        return { outcome: 'reupload-blocked', stopRetry: true, row: liveRow.row, eligibility,
          feedback: `重传未完成（当前版本${eligibility.status}，已停止自动重投）` };
      }
      if (eligibility?.state !== 'allowed') {
        return { outcome: 'reupload-blocked', row: liveRow.row, sheetId, orderId: initialOrderId,
          eligibility, feedback: reuploadEligibilityFeedback(eligibility) };
      }
      // The order lock spans the live precheck and upload. Revalidate sheet identity after the page read.
      const current = selectTargetRow(await readBeforePublish(readRows), { sheetId, videoId: liveRow.videoId, expectedOrder: liveRow });
      check(current.taskId === liveRow.taskId && current.orderId === liveRow.orderId &&
        current.specifiedTitle === liveRow.specifiedTitle && current.aiGenerated === liveRow.aiGenerated &&
        current.name === liveRow.name && current.status === liveRow.status &&
        (options.retryAfter == null || !current.republishAction), '重传预检期间登记资料已变化，请重新选择重传');
    }
    let titlePool;
    if (!options.caption?.trim() && !liveRow.specifiedTitle?.trim() &&
        !historicalRecord?.videoTitle?.title &&
        !historicalRecord?.receipts?.['video-ready']?.editor?.sheetCopy &&
        !historicalRecord?.publication?.receipt?.workCaption) {
      titlePool = await readTitles(category);
    }
    const recentTitles = [
      ...((initialState.recentTitles ?? []).filter(t => !t.category || t.category === category).map(t => t.title)),
      ...((initialState.completed ?? []).map(r => r.videoTitle?.title).filter(Boolean)),
    ];
    const selectedTitle = resolveCaptionChoice({
      explicitCaption: options.caption,
      liveRow,
      historicalRecord,
      titlePool,
      recentTitles,
    });

    const previousSource = historicalRecord?.receipts?.['source-verified'] ?? null;

    if (options.dryRun) {
      const prechecked = await verifySource({ identity: liveRow });
      const prevBytes = previousSource?.bytes ?? previousSource?.apiFile?.bytes ?? previousSource?.apiMedia?.bytes ?? null;
      const prevUrl = previousSource?.apiMedia?.url ?? null;
      return {
        outcome: 'dry-run',
        sheetId,
        row: liveRow.row,
        category,
        videoId: liveRow.videoId,
        name: liveRow.name,
        taskId: liveRow.taskId,
        taskTitle: expectedTaskTitle,
        orderId: initialOrderId,
        creator: account.creator,
        parentSpace: account.space,
        feishuStatus: liveRow.status,
        aiGenerated: liveRow.aiGenerated || '否',
        declaration,
        captionChoice: selectedTitle,
        source: {
          ...prechecked,
          previousBytes: prevBytes,
          previousUrl: prevUrl,
          changedFromPrevious: prevBytes !== null
            ? (prevBytes !== prechecked.apiMedia?.bytes || (prevUrl !== null && prevUrl !== prechecked.apiMedia?.url))
            : null,
        },
      };
    }

    const prechecked = await verifySource({ identity: liveRow }).catch(() => null);
    const needsTranscode = Boolean(
      options.transcode || options.dedup ||
      (options.trimHeadFrames ?? 0) > 0 || (options.trimTailFrames ?? 0) > 0 ||
      (options.dropCutFrames ?? 0) > 0,
    );
    const priorVersion = historicalRecord?.reuploadHistory?.at(-1);
    const priorReceipt = historicalRecord?.publication?.receipt;
    const currentMedia = prechecked?.apiMedia;
    if (options.reuseCurrentPublication && !options.prepareOnly && !needsTranscode &&
        liveRow.status === '已投稿' && priorVersion?.mode === 'normal' && !priorVersion.transcode &&
        priorVersion.videoId === String(liveRow.videoId) && numericId(priorVersion.awemeId) &&
        priorReceipt?.itemId === priorVersion.awemeId && priorReceipt.taskId === liveRow.taskId &&
        priorReceipt.orderId === initialOrderId && historicalRecord.videoTitle?.title === selectedTitle.title &&
        (historicalRecord.identity.aiGenerated === '是') === (declaration === 'ai') &&
        currentMedia?.url && currentMedia.url === previousSource?.apiMedia?.url &&
        currentMedia.bytes > 0 && currentMedia.bytes === previousSource.apiMedia.bytes) {
      const checkState = readJsonFile(reviewPath, {})[`${sheetId}:${initialOrderId}`];
      if (!checkState?.rejected && checkState?.status !== '已删除') {
        return {
          outcome: 'already-published', row: liveRow.row, sheetId, category, version: priorVersion.version,
          taskId: liveRow.taskId, orderId: initialOrderId, videoId: liveRow.videoId,
        };
      }
    }
    preparing = true;
    downloadedSource = await fetchSource({ identity: liveRow });
    if (prechecked?.apiMedia) downloadedSource.apiMedia = prechecked.apiMedia;
    if (needsTranscode) {
      const rawReceipt = { ...downloadedSource };
      const transcoded = await transcodeVideo(downloadedSource.apiFile.path, liveRow.videoId, {
        dedup: Boolean(options.dedup),
        attemptIndex: options.dedup ? (historicalRecord?.reuploadHistory ?? []).filter(item => item.mode === 'dedup').length : 0,
        trimHeadFrames: options.trimHeadFrames,
        trimTailFrames: options.trimTailFrames,
        dropCutFrames: options.dropCutFrames,
        maxCuts: options.maxCuts ?? 6,
      });
      // Immediately clean up the untranscoded raw download and track the transcoded file as the staged upload source.
      try { removeSource(rawReceipt); } catch {}
      downloadedSource = {
        ...downloadedSource,
        rawBytes: rawReceipt.apiFile?.bytes ?? null,
        apiFile: {
          path: transcoded.path,
          bytes: transcoded.bytes,
          modifiedAt: transcoded.modifiedAt,
        },
        bytes: transcoded.bytes,
      };
      transcodeReport = {
        before: transcoded.before,
        after: transcoded.after,
        plan: transcoded.plan,
        rawBytes: rawReceipt.apiFile?.bytes ?? null,
        transcodedBytes: transcoded.bytes,
      };
    }

    const fileStat = statSync(downloadedSource.apiFile.path);
    const spaceName = `重传投稿-${category}-${sheetId}-${liveRow.videoId}`;

    preparing = false;
    const browserResult = await runBrowser({
      autoRetry: options.autoRetry,
      spaceName,
      parentSpace: account.space,
      taskId: liveRow.taskId,
      expectedTaskTitle,
      initialOrderId,
      videoId: liveRow.videoId,
      creator: account.creator,
      category,
      sheetCopy: selectedTitle.explicitCaption ? undefined : selectedTitle.title,
      explicitCaption: selectedTitle.explicitCaption,
      declaration,
      sourcePath: downloadedSource.apiFile.path,
      sourceBytes: fileStat.size,
      sourceMtimeMs: fileStat.mtimeMs,
      prepareOnly: Boolean(options.prepareOnly),
      fromXingtu: Boolean(options.fromXingtu),
    });

    if (browserResult.outcome === 'retry-before-publish') {
      throw Object.assign(new Error(browserResult.message), { safeBeforePublish: true });
    }
    if (browserResult.outcome === 'prepared') {
      return {
        ...browserResult,
        sheetId,
        row: liveRow.row,
        category,
        feishuStatus: liveRow.status,
        stagedVideoPath: downloadedSource.apiFile.path,
        stagedVideoBytes: fileStat.size,
      };
    }

    check(browserResult.outcome === 'published' && numericId(browserResult.publishedWork?.awemeId) &&
      String(browserResult.taskId) === String(liveRow.taskId) &&
      (!numericId(initialOrderId) || String(browserResult.orderId) === String(initialOrderId)),
    '平台投稿回执待核对');
    const releaseWorkflow = await acquireWorkflowLock(directory);
    try {
      const latestState = readJsonFile(statePath, { inProgress: [], completed: [] });
      const latestChecks = readJsonFile(reviewPath, {});
      const { nextState, nextChecks, updatedRecord } = applyLedgerReuploadUpdate({
        state: latestState,
        checks: latestChecks,
        liveRow,
        dedup: Boolean(options.dedup),
        transcodeReport,
        historicalRecord,
        sourceReceipt: downloadedSource,
        selectedTitle,
        browserResult,
        nowMs: now(),
      });
      const tmpState = `${statePath}.${process.pid}.tmp`;
      writeFileSync(tmpState, `${JSON.stringify(nextState)}\n`, { mode: 0o600 });
      renameSync(tmpState, statePath);
      version = updatedRecord.reuploadHistory.at(-1).version;

      const tmpReview = `${reviewPath}.${process.pid}.tmp`;
      writeFileSync(tmpReview, JSON.stringify(nextChecks), { mode: 0o600 });
      renameSync(tmpReview, reviewPath);
    } finally {
      releaseWorkflow();
    }

    // Refresh live Feishu row before writeback in case row index shifted while uploading.
    const latestRows = await readRows();
    const currentLive = selectTargetRow(latestRows, {
      videoId: liveRow.videoId,
      sheetId,
      expectedOrder: numericId(liveRow.orderId) ? liveRow : undefined,
    });

    if (!currentLive.orderId && numericId(browserResult.orderId)) {
      await syncIds(currentLive, { taskId: browserResult.taskId, orderId: browserResult.orderId });
    }

    let updatedRow = currentLive;
    if (currentLive.status !== '已投稿') {
      updatedRow = await markSubmitted(currentLive, currentLive.status, {
        taskId: browserResult.taskId, orderId: browserResult.orderId,
      });
    }
    if (currentLive.result === triggerResults.rejected || claimedTrigger(currentLive.result)) {
      await writeTrigger(updatedRow.row, triggerResults.submitted, sheetId).catch(() => {});
    }

    let stagedCleaned = false;
    try {
      removeSource(downloadedSource);
      stagedCleaned = !existsSync(downloadedSource.apiFile.path);
    } catch {
      stagedCleaned = false;
    }

    return {
      ...browserResult,
      sheetId,
      row: updatedRow.row,
      category,
      version,
      previousFeishuStatus: liveRow.status,
      feishuStatus: updatedRow.status,
      sourceBytes: fileStat.size,
      previousSourceBytes: previousSource?.bytes ?? previousSource?.apiFile?.bytes ?? previousSource?.apiMedia?.bytes ?? null,
      ...(transcodeReport ? { transcode: transcodeReport } : {}),
      stagedCleaned,
    };
  } catch (error) {
    if (downloadedSource && !options.prepareOnly) {
      try { removeSource(downloadedSource); } catch {}
    }
    if (preparing) error.safeBeforePublish = true;
    if (version) error.reuploadVersion = version;
    throw error;
  } finally {
    for (const release of releases.reverse()) release();
  }
}

function printHelp() {
  console.log([
    '用法: node .agents/skills/xingtu-reupload-video/scripts/reupload.mjs <成片ID> [选项]',
    '',
    '选项:',
    '  --brand <品牌标识>       指定要操作的品牌配置（默认 zaowuzhe）',
    '  --sheet <子表ID|品类>   指定子表（如品类名称或子表 ID），同成片多表登记时必填',
    '  --row <行号>            指定飞书行号消歧',
    '  --caption <文案>        覆盖本次作品简介（默认读飞书指定标题，否则沿用原单已抽标题）',
    '  --prepare-only          上传新版视频并配好封面/声明后停在「发布」前，保留页面供人工核对',
    '  --dedup                 开启去重抽切镜帧转码（默认裁首8帧/尾10帧 + 自动检测最多6个切镜点各抽3帧 + 微裁重编码）',
    '  --drop-cut-frames <N>   在每个自动识别的切镜点前抽掉 N 帧（音画同步拼接）',
    '  --max-cuts <M>          最多在 M 个切镜点抽帧（默认 6）',
    '  --transcode             开启 FFmpeg H.264/AAC 重编码并剥离剪映/容器元数据',
    '  --trim-head-frames <N>  精确裁切开头 N 帧并重编码',
    '  --trim-tail-frames <N>  精确裁切结尾 N 帧并重编码',
    '  --from-xingtu           先从巨量星图达人任务详情点击「立即投稿」获取最新订单入口',
    '  --dry-run               只读预检飞书行、历史回执与红魔方新版原片信息，不下载不操作浏览器',
  ].join('\n'));
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const cliOptions = parseCliArgs(process.argv.slice(2));
    if (cliOptions.help) {
      printHelp();
    } else {
      const result = await reuploadVideo(cliOptions);
      console.log(JSON.stringify(result, null, 2));
    }
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
