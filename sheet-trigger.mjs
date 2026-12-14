import { activeBrandId, activeStateDirectory, defaultBrandId, extractBrandFromArgs } from './config/brand.mjs';
import { executable, resolveCommandInvocation } from './config/machine.mjs';
import { setTimeout as delay } from 'node:timers/promises';
import { randomUUID } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { existsSync, linkSync, mkdirSync, readdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { customerOrderSpaceFor, createBrowserSession, defaultCreatorPublishIntervalMs } from './browser.mjs';
import { accountFor, categorySettingsFor, customerAccount } from './category.mjs';
import { isInsufficientCustomerBalanceError, probeCustomerAvailableBalance, taskCreationBalance } from './customer-actions.mjs';
import { isXingtuQuietHours, nextBeijingMorningTen, nextXingtuOpenTime, wakeWorkbook } from './feishu-edit-events.mjs';
import { clearRepublishAction, writeRepublishFeedback, clearOccupiedTaskIdAsync, correctSourceVideoIdAsync, findSameRegistration, readSheetTriggers, readSheetTriggersAsync, waitsForTaskId, sameSheet, readTriggerProtection, readTriggerProtectionAsync, claimedTrigger, finishedTrigger, triggerResults, videoIdFrom, writeProgressBatch, writeProgressBatchAsync, writeSheetTrigger, writeSheetTriggerAsync, isPostedPublicationStatus, isRejectedPublicationStatus, isTransientFeishuError, isTriggerSheet } from './registration.mjs';
import { resolveApiVideoByName } from './source-api.mjs';
import { createOrderBrowserSession, runFromSheet } from './run-from-sheet.mjs';
import { correctedEyeIdentity, createWorkflow } from './workflow.mjs';
import { reuploadVideo } from './.agents/skills/xingtu-reupload-video/scripts/reupload.mjs';

const source = activeBrandId === defaultBrandId ? 'xingtu-sheet' : `xingtu-sheet-${activeBrandId}`;
const eventType = 'order.requested';
const exceptionType = 'order.needs-review';
const recoveryType = 'order.resume-reviewed';

function exceptionEvent(requestId, row, videoId, detail) {
  const subject = /^\d+$/.test(videoId ?? '') ? `row-${row}-video-${videoId}` : `row-${row}`;
  return { id: `${requestId}-review`, type: exceptionType, subject,
    summary: `飞书星图第 ${row} 行未能自动办完，请按同单回执核对`, ...(detail ? { detail } : {}) };
}

function reportOrderException(request, row, detail) {
  const { sheetId, category, videoId } = request.identity;
  return exceptionEvent(request.event.id, row, videoId, JSON.stringify({ sheetId, category, row, videoId, ...detail }));
}
const queuePath = join(activeStateDirectory, 'sheet-trigger.json');
const allow = ['task-published', 'assigned', 'enrolled', 'ordered', 'video-ready', 'posted'];
const R = triggerResults;
const finishedResult = status => isRejectedPublicationStatus(status) ? R.rejected : R.submitted;
const progressByStage = { inspect: R.customer, 'source-verified': R.source, 'form-ready': R.customer,
  'task-published': R.customer, assigned: R.customer, enrolled: R.enroll, ordered: R.order,
  'video-ready': R.upload, posted: R.publish, 'publish-writeback': R.publish };
function pausedResult(stage, summary) {
  if (/星图客户账户余额不足/.test(summary)) return R.insufficientBalance;
  if (/^已暂停｜[^\r\n｜]{1,90}$/.test(summary)) return summary;
  const explicitPause = summary?.match(/已暂停｜[^\r\n｜]{1,80}/)?.[0];
  if (explicitPause) return explicitPause;
  const missingId = summary?.match(/查无成片ID\s*(\d+)/);
  if (missingId) return `已暂停｜红魔方查无成片ID ${missingId[1]}，请核对成片ID`;
  const wrongName = summary?.match(/红魔方成片名称与飞书登记不一致：ID\s*(\d+)\s*对应「([^」]+)」/);
  if (wrongName) return `已暂停｜成片ID ${wrongName[1]} 对应「${wrongName[2].slice(0, 26)}」，与本行名称不符`;
  if (/飞书中成片 ID 不唯一，不能自动校正名称/.test(summary)) return '已暂停｜成片ID在本表重复且名称与红魔方不符，请核对';
  if (/星图客户账号.*登录/.test(summary)) return '已暂停｜星图客户账号登录失效或触发验证，请在客户空间完成后继续';
  if (/Page budget reached/.test(summary)) return R.capacityStop;
  if (workflowLockError.test(summary)) return R.lockStop;
  if (/是否含AI生成/.test(summary)) return R.ai;
  if (/已过达人招募时间/.test(summary)) return R.expired;
  if (/Target\.(activateTarget|attachToTarget)|EGO_PAGE_UNRESPONSIVE/.test(summary)) return R.browserError;
  if (stage === 'form-ready' && /timed out/.test(summary)) return R.searchError;
  return ({ 'source-verified': R.sourceError, inspect: R.customerError, 'form-ready': R.customerError,
    'task-published': R.customerError, assigned: R.customerError, enrolled: R.enrollError,
    ordered: R.orderError, 'video-ready': R.uploadError, 'publish-begin': R.publishError, 'verify-post': R.publishError, posted: R.publishError,
    'publish-writeback': R.publishError, writeback: R.publishError })[stage] ?? R.stopped;
}

function isTaskOccupiedInLedger(ledgerDir, category, taskId, videoId) {
  if (!ledgerDir || !category || !taskId) return false;
  const matchesOther = rec => rec?.identity?.category === category &&
    String(rec?.identity?.videoId ?? '') !== String(videoId ?? '') &&
    (rec?.identity?.taskId === taskId || rec?.receipts?.['task-published']?.taskId === taskId || rec?.receipts?.assigned?.taskId === taskId) &&
    Boolean(rec?.publication?.receipt || rec?.receipts?.ordered || rec?.tableStatus);
  try {
    const hot = JSON.parse(readFileSync(join(ledgerDir, 'receipt.json'), 'utf8'));
    if ([...(hot.completed ?? []), ...(hot.inProgress ?? [])].some(matchesOther)) return true;
  } catch {}
  try {
    const archive = readFileSync(join(ledgerDir, 'receipt-archive.jsonl'), 'utf8');
    for (const line of archive.split('\n')) {
      if (!line.trim()) continue;
      try { if (matchesOther(JSON.parse(line))) return true; } catch {}
    }
  } catch {}
  return false;
}
const finalPublication = status => isPostedPublicationStatus(status) || isRejectedPublicationStatus(status);
const waitingForWorkEvidence = row => row.result?.startsWith('已暂停｜原任务已有作品，待核对同单归属');
const userControlDiagnostic = /(?:Control of this task space|The task) is (?:with|under) (?:the )?user|正由用户控制/i;
const transientBrowserError = /waitFor(?:Function|Selector|URL) timed out|(?:goto|reload|click|fill|press|hover) timed out|EGO_PAGE_(?:UNRESPONSIVE|EVALUATION_TIMED_OUT)|等待 S 盘原片|多次刷新报名名单后|星图没有返回新的抖音投稿窗口|话题 #\S+ 尚未生效|未找到唯一话题候选 #\S+|编辑器中未核实对应的星图任务和达人账号/i;
// Ego reports the task space as either a bare name or a quoted name followed by a period.
const capacitySpaceName = value => value?.trim().match(/^(?:["“]([^"”]+)["”]|([^\s（(｜.。]+))/u)?.slice(1).find(Boolean);
const pageTimeout = /^page\.(?:goto|reload) timed out|^(?:page\.)?waitFor(?:Function|Selector|URL) timed out|^CDP request timed out:|^EGO_PAGE_(?:UNRESPONSIVE|EVALUATION_TIMED_OUT)\b|Execution context was destroyed|navigating frame was detached|Target closed|Session closed|请先在当前任务详情核查报名状态|当前无法接入已有|正由用户控制|(?:Control of this task space|The task) is (?:with|under) (?:the )?user|原单临时空间.*已不存在|未找到已核对的同单抖音编辑页|飞书星图登记表接口(?:未成功返回|暂时不可用)|Command failed:.*lark-cli|红魔方\s*(?:API\s*(?:取片|原片预检|查询)(?:未完成|失败)|原片(?:未下载成功|预检未通过))/i;
const interruptedPage = /^page\.(?:click|fill|press|hover|selectOption) (?:timed out|failed)\b|^page \S+ was closed\b|^Page \S+ .*did not answer \S+ within \d+ms|^['"](?:Runtime\.evaluate|Page\.(?:getFrameTree|navigate))['"] wasn't found|cannot intercept a file chooser without a Page session|A browser permission prompt .* has appeared|JavaScript evaluation failed.*Cannot read properties of (?:null|undefined)|Selector input\[type="file"\] matched \d+ elements/i;
const recoverablePreCommitUiRace = /巨量千川账户 ID 与本次配置的名单不一致|报名日期回读不符|未找到自定义保留时长输入框|保存后未核实竖、横两张封面预览|作品标题未留空、简介回读不符或话题未生效|达人搜索结果无法唯一核对姓名和星图ID|打开下单弹窗前未核实目标达人和 300 元报价|多次刷新报名名单后仍未核实/;
const pendingRecheckStatus = /^待核实(?:｜|$)/;
const workflowLockError = /已有流程正在写状态/;
const enrollmentRecheck = (request, row) => row?.result === R.preheat && request.notBefore != null && Boolean(request.preheatChecks);
const autoRecoverableResults = new Set([
  R.received, R.queued,
  R.source, R.customer, R.enroll, R.order, R.upload, R.publish,
  R.interrupted, R.capacity, R.capacityStop, R.lock, R.lockStop,
  R.pageRetry, R.searchError, R.browserError, R.preview, R.feishuRetry,
  R.sourceError, R.insufficientBalance, R.customerError, R.enrollError, R.orderError, R.uploadError,
  R.publishError, R.stopped,
]);
const isSourcePauseResult = value => value === R.sourceError ||
  (typeof value === 'string' && /^已暂停｜(?:红魔方查无成片ID|成片ID)/.test(value));
const isAutoRecoverableResult = value => autoRecoverableResults.has(value) ||
  (typeof value === 'string' && /^已暂停｜(?:红魔方查无成片ID\s*\d+|星图(?:达人|客户)账号)/.test(value));

function waitingRequest(request, type, changes) {
  const next = { ...request, ...changes };
  if (type !== 'preheat') delete next.preheatChecks;
  if (type !== 'capacity') {
    delete next.capacityRetries;
    delete next.capacityUntil;
    delete next.capacitySpace;
  }
  return next;
}

function processAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    if (error.code === 'ESRCH') return false;
    if (error.code === 'EPERM') return true;
    throw error;
  }
}

function claimWorker(workerPath, role = 'batch') {
  mkdirSync(dirname(workerPath), { recursive: true, mode: 0o700 });
  const claim = `${workerPath}.${randomUUID()}.tmp`;
  writeFileSync(claim, JSON.stringify({ pid: process.pid, role }), { flag: 'wx', mode: 0o600 });
  try {
    linkSync(claim, workerPath);
    return () => unlinkSync(workerPath);
  } catch (error) {
    if (error.code === 'EEXIST') return null;
    throw error;
  } finally {
    unlinkSync(claim);
  }
}

export const defaultMaxConcurrency = 12;
const balanceCheckTimeoutMs = 55_000;
const balanceCheckIntervalMs = 5 * 60_000;

export function shouldEscalateReviewToCodex(review) {
  if (!review?.detail) return true;
  let detail;
  try {
    detail = JSON.parse(review.detail);
  } catch {
    return true;
  }
  if (!detail?.automaticRetry || !['resume', 'sync-ids', 'verify-post'].includes(detail?.recovery?.action)) {
    return true;
  }
  return (detail.autoCooldowns ?? 1) >= 2;
}

export function createSheetTrigger({ path = queuePath, readRows = readSheetTriggers, authorized = readTriggerProtection,
  write = writeSheetTrigger, workflow = createWorkflow(), run = runFromSheet, wait = delay, pollInterval = 15000,
  now = Date.now, quietHours = path === queuePath, maxConcurrency = defaultMaxConcurrency,
  categoryConcurrency = category => categorySettingsFor(category).maxConcurrentOrders,
  readAvailableBalance, reupload = reuploadVideo, clearRepublish = clearRepublishAction,
  republishFeedback = writeRepublishFeedback } = {}) {
  const inQuietWindow = () => Boolean(quietHours && isXingtuQuietHours(now()));
  const consumedPath = `${path}.consumed`;
  const workerPath = `${path}.worker`;
  const republishPath = `${path}.republish`;
  const resumeInbox = `${path}.resume`;
  const balanceCheckPath = `${path}.balance-check`;
  const readRowsAsync = readRows === readSheetTriggers ? readSheetTriggersAsync : async () => readRows();
  const authorizedAsync = authorized === readTriggerProtection ? readTriggerProtectionAsync : async sheetId => authorized(sheetId);
  const writeAsync = write === writeSheetTrigger ? writeSheetTriggerAsync : async (row, value, sheetId) => write(row, value, sheetId);

  function readState(file, fallback) {
    try {
      return JSON.parse(readFileSync(file, 'utf8'));
    } catch (error) {
      if (error.code === 'ENOENT') return fallback;
      throw error;
    }
  }

  function saveState(file, state) {
    mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
    const temp = `${file}.${process.pid}.tmp`;
    writeFileSync(temp, JSON.stringify(state), { mode: 0o600 });
    renameSync(temp, file);
  }

  function requests() {
    const state = readState(path, null);
    return state?.requests ?? (state ? [state] : []);
  }

  function creatorLimitReached(account) {
    if (path !== queuePath || !account?.creatorId) return false;
    const resumeAt = nextBeijingMorningTen(now());
    const { completed = [] } = readState(join(dirname(path), 'receipt.json'), {});
    return completed.some(record => {
      const lastAttempt = record.publication?.retryChecks?.at(-1);
      if (!/抖音创作者中心提示今天投稿次数已达到上限/.test(lastAttempt?.evidence ?? '')) return false;
      const attemptedAt = Date.parse(lastAttempt.startedAt);
      return Number.isFinite(attemptedAt) && attemptedAt <= now() &&
        nextBeijingMorningTen(attemptedAt) === resumeAt &&
        categorySettingsFor(record.identity?.category).creatorId === account.creatorId;
    });
  }

  function republishJobs() {
    return readState(republishPath, []);
  }

  function recordRepublish(job, next) {
    const queue = republishJobs().filter(item => item.event.id !== job.event.id);
    if (next) queue.push(next);
    saveState(republishPath, queue);
  }

  function republishNotice(row, message) {
    try {
      republishFeedback(row, message);
    } catch (error) {
      console.warn(`飞书第 ${row.row} 行重传状态未同步：${error.message}`);
    }
  }

  const republishActions = ['重传新版', '抽帧转码重传'];
  const validId = value => /^\d+$/.test(String(value ?? ''));
  const sameRepublishOrder = (row, entry) => sameSheet(row, entry) &&
    String(row.taskId) === String(entry.taskId) && String(row.orderId) === String(entry.orderId);

  const runnableRepublish = job => job.phase === 'running' ||
    (job.phase === 'queued' && !(job.notBefore > now()));
  const retryMinutes = [3, 15, 60, 180, 360, 720];
  const sameMaterial = (a, b) => String(a.videoId) === String(b.videoId) && a.name === b.name &&
    a.aiGenerated === b.aiGenerated && a.specifiedTitle === b.specifiedTitle &&
    a.category === b.category && a.publicationMode === b.publicationMode;

  function deferRepublish(job, entry, reason) {
    const attempt = job.retryCount ?? 0;
    if (attempt >= retryMinutes.length || republishJobs().some(other =>
        other.event.id !== job.event.id && sameRepublishOrder(entry, other.entry))) return null;
    const minutes = retryMinutes[attempt];
    const notBefore = now() + minutes * 60_000;
    const next = { ...job, phase: 'queued', retryCount: attempt + 1, notBefore,
      event: { ...job.event, id: randomUUID() } };
    const status = `重传未完成（${reason}，${minutes}分钟后自动复核 ${attempt + 1}/${retryMinutes.length}）`;
    return { next, status };
  }

  function acceptRepublish(rows) {
    for (const row of rows) {
      if (!isTriggerSheet(row.sheetId) || !republishActions.includes(row.republishAction)) continue;
      try {
        if (!validId(row.taskId) || !validId(row.orderId)) {
          clearRepublish(row.row, row.sheetId);
          const missing = [!validId(row.taskId) && '星图任务 ID', !validId(row.orderId) && '抖音订单 ID'].filter(Boolean);
          republishNotice(row, `重传未完成（缺少有效的${missing.join('和')}）`);
          continue;
        }
        const existing = republishJobs().find(job => job.phase === 'reset' && sameRepublishOrder(row, job.entry));
        const job = existing ?? {
          entry: row, action: row.republishAction, phase: 'reset', requestedAt: now(),
          event: { id: randomUUID(), source, type: eventType, subject: `row-${row.row}`,
            detail: JSON.stringify({ row: row.row, sheetId: row.sheetId, videoId: row.videoId,
              republish: true, republishAction: row.republishAction }) },
        };
        // Journal the click before clearing it. A failed clear leaves it in the reset phase.
        if (!existing) recordRepublish(job, job);
        clearRepublish(row.row, row.sheetId);
        recordRepublish(job, { ...job, phase: 'queued' });
        for (const previous of republishJobs().filter(item => (item.phase === 'review' || (item.phase === 'queued' && item.retryCount)) && sameRepublishOrder(row, item.entry))) {
          recordRepublish(previous, null);
        }
      } catch (error) {
        console.warn(`飞书第 ${row.row} 行重传自复位待重试：${error.message}`);
      }
    }
    for (const job of republishJobs().filter(item => item.phase === 'reset')) {
      const row = rows.find(entry => sameRepublishOrder(entry, job.entry));
      // Recover if the process stopped after the reset reached Feishu.
      if (row && !row.republishAction) recordRepublish(job, { ...job, phase: 'queued' });
    }
  }

  async function processRepublishes(finish) {
    const results = [];
    const session = createBrowserSession(undefined, undefined, { wait, now });
    const admitUntil = now() + 12 * 60_000;
    try {
      while (!inQuietWindow() && now() < admitUntil) {
        const rows = await readRowsAsync();
        acceptRepublish(rows);
        const wave = republishJobs().filter(runnableRepublish).slice(0, maxConcurrency);
        if (!wave.length) break;
        const processing = Promise.all(wave.map(async job => {
          const matches = rows.filter(row => sameRepublishOrder(row, job.entry));
          const [entry] = matches;
          let pendingReview;
          try {
            if (matches.length !== 1) throw new Error('飞书原任务和订单需唯一匹配');
            if (!sameMaterial(entry, job.entry)) throw new Error('原单素材或投稿资料已变化，请重新选择重传');
            if (job.reviewed && (String(entry.videoId) !== String(job.entry.videoId) || entry.name !== job.entry.name ||
                entry.status !== job.entry.status || entry.aiGenerated !== job.entry.aiGenerated ||
                entry.specifiedTitle !== job.entry.specifiedTitle)) {
              throw new Error('重传已核对的成片、审核状态或投稿资料有变化，请重新选择重传');
            }
            if (job.phase === 'running') throw new Error('上次重传中断，请先核对平台投稿回执');
            return await session.withCreatorPublish(accountFor(entry).creatorId, async () => {
              recordRepublish(job, { ...job, phase: 'running' });
              try {
                const result = await reupload({
                  sheetId: entry.sheetId, expectedOrder: entry, dedup: job.action === '抽帧转码重传',
                  reuseCurrentPublication: true, retryAfter: job.requestedAt, isRetry: Boolean(job.retryCount),
                  autoRetry: (job.retryCount ?? 0) < retryMinutes.length,
                }, { directory: dirname(path), readRows: readRowsAsync });
                const blocked = result.outcome === 'reupload-blocked';
                const finalVersion = /^(结果公示中|已发布|已完成发布|已完成|已结算|已结束|已删除)$/.test(result.eligibility?.status);
                const retry = blocked && !finalVersion && !result.stopRetry &&
                  deferRepublish(job, entry, result.eligibility?.status || '原单重投入口待核实');
                if (retry) pendingReview = retry.next;
                const exhausted = blocked && !finalVersion && !result.stopRetry && job.retryCount >= retryMinutes.length;
                const status = retry ? retry.status : exhausted ?
                  `重传待核对（自动复核已达上限，${result.eligibility?.status || '未核实重投入口'}）` :
                  blocked ? result.feedback : `重传已完成（第 ${result.version} 版）`;
                republishNotice({ ...entry, row: result.row ?? entry.row }, status);
                return { row: entry.row, status };
              } finally {
                // Browser preparation takes variable time. Keep a gap after the previous publish ends.
                await wait(defaultCreatorPublishIntervalMs);
              }
            });
          } catch (error) {
            const blockedFulfillment = error.message.includes('抖音星图任务卡提示「履约状态异常」，原订单暂不可重传');
            if (matches.length === 1 && !error.reuploadVersion && (error.safeBeforePublish || blockedFulfillment ||
                /同一原单正在后台办理中/.test(error.message))) {
              const retry = deferRepublish(job, entry, blockedFulfillment ? '履约状态异常' : '发布前操作未完成');
              if (retry) {
                pendingReview = retry.next;
                republishNotice(entry, retry.status);
                return { row: entry.row, status: retry.status };
              }
            }
            const status = error.reuploadVersion ? `重传待核对（第 ${error.reuploadVersion} 版已投稿，回写待核对）` :
              blockedFulfillment ? '重传未完成（抖音提示履约状态异常，需核对星图原单是否允许重投）' :
                `重传待核对（${String(error.message).replace(/[\r\n｜]/g, ' ').slice(0, 90)}）`;
            if (matches.length === 1) republishNotice(entry, status);
            const reviewId = job.event.id + '-review';
            const canRecover = !job.reviewed && !error.reuploadVersion && matches.length === 1 &&
              error.message.startsWith('浏览器重传执行失败：Error: 保存后未核实竖、横两张封面预览');
            const review = reportOrderException({ ...job, identity: job.entry }, job.entry.row, {
              stage: 'republish', error: error.message.slice(0, 300),
              ...(canRecover ? { recovery: { reviewId, action: 'republish-precommit' },
                taskId: entry.taskId, orderId: entry.orderId, republishAction: job.action } : {}),
            });
            if (canRecover) pendingReview = { ...job, phase: 'review', reviewId, review, reviewDispatchedAt: now() };
            return { row: job.entry.row, status, review };
          } finally {
            // Replace the running entry atomically, including its new dispatch ID.
            recordRepublish(job, pendingReview);
          }
        }));
        for (let finished = false; !finished; ) {
          const timer = new AbortController();
          try {
            const completed = await Promise.race([processing, delay(pollInterval, null, { signal: timer.signal })]);
            if (completed) {
              results.push(...completed);
              finished = true;
            } else {
              try { acceptRepublish(await readRowsAsync()); }
              catch (error) { console.warn('重传期间查表失败：', error.message); }
            }
          } finally {
            timer.abort();
          }
        }
      }
      const [first, ...companions] = results;
      return companions.length ? { ...first, companions } : first ?? { status: '重传请求等待办理' };
    } finally {
      await finish?.();
    }
  }

  function balanceCheckDue() {
    return !inQuietWindow() && !(readState(balanceCheckPath, {}).nextCheckAt > now()) &&
      !requests().some(item => item.balanceRecovery && !item.blocked) &&
      readState(consumedPath, []).some(item => item.halted && (item.balanceWait || item.retryAfter == null));
  }

  function balanceWaiters(rows) {
    const ledger = readState(join(dirname(path), 'receipt.json'), {}).inProgress ?? [];
    const queued = requests();
    return readState(consumedPath, []).flatMap(item => {
      if (!item.halted || (item.balanceWait?.accountId && item.balanceWait.accountId !== customerAccount.accountId)) return [];
      let row;
      try { row = findSameRegistration(rows, item.identity); } catch { return []; }
      if (!row.checked || row.status || waitsForTaskId(row) || !isTriggerSheet(row.sheetId) ||
          !['是', '否'].includes(row.aiGenerated) || queued.some(request => rowForConsumed([row], request)) ||
          (row.result !== R.insufficientBalance && !(item.balanceWait && row.result === R.customer) &&
            !(item.balanceWait && row.result === R.order))) return [];
      // Older balance pauses did not store the amount. Only the known creation total can be reconstructed.
      const record = ledger.find(entry => entry.identity.sheetId === row.sheetId &&
        String(entry.identity.videoId) === String(row.videoId) && entry.identity.sequence === row.sequence);
      if (!record || record.verifiedOrder || record.receipts?.ordered) return [];
      const beforeTaskPublish = row.publicationMode === '创建星图' && !row.taskId && !record.receipts?.['task-published'] &&
        (!record.pending || record.pending.stage === 'task-published');
      const required = item.balanceWait?.required ?? (beforeTaskPublish ? taskCreationBalance(row) : null);
      if (!Number.isFinite(required) || required <= 0) return [];
      return [{ sheetId: row.sheetId, row: row.row, videoId: String(row.videoId), required }];
    });
  }

  async function recoverBalanceWaiter(rows) {
    if (!readAvailableBalance || !balanceCheckDue()) return [];
    saveState(balanceCheckPath, { nextCheckAt: now() + balanceCheckIntervalMs });
    if (!balanceWaiters(rows).length) return [];
    let balance;
    try { balance = await readAvailableBalance(); }
    catch (error) {
      console.warn('星图账户余额复查未完成：', error.message);
      return [];
    }
    if (!Number.isFinite(balance) || balance < 0 || inQuietWindow()) return [];
    const currentRows = await readRowsAsync();
    for (const target of balanceWaiters(currentRows)) {
      if (balance + 1e-6 < target.required) continue;
      const protection = new Map();
      if (!await batchAuthorized(protection, target.sheetId)) continue;
      const { sheetId, row, videoId } = target;
      const { resumed } = restoreRequests(currentRows, [{ sheetId, row, videoId }], { protection, balanceRecovery: true });
      if (!resumed.length) continue;
      // The durable queued request prevents additional release until it leaves the payment stages.
      saveState(balanceCheckPath, { nextCheckAt: now() });
      return resumed;
    }
    return [];
  }

  async function checkBalanceWaiters() {
    if (!balanceCheckDue()) return [];
    const release = claimWorker(workerPath, 'balance');
    if (!release) return [];
    try { return await recoverBalanceWaiter(await readRowsAsync()); }
    finally { release(); }
  }

  function applyCapacityWakeup(space, closed, rows) {
    const queue = requests();
    const checkedAt = now();
    let ledger;
    let remaining = closed;
    for (const item of queue) {
      if (!remaining || item.pid || item.blocked || !item.capacityRetries || !(item.notBefore > checkedAt)) continue;
      let row;
      try { row = findSameRegistration(rows, item.identity); } catch { continue; }
      if (!row.checked || row.result !== R.capacity) continue;
      let waitingSpace = item.capacitySpace;
      if (item.capacityUntil === undefined) {
        // Old entries have no space name. Infer only for new-task rows
        // still before publication, which can only be waiting on a customer tab.
        ledger ??= readState(join(dirname(path), 'receipt.json'), {}).inProgress ?? [];
        const record = ledger.find(record => record.identity.sheetId === item.identity.sheetId &&
          record.identity.videoId === item.identity.videoId && record.identity.sequence === item.identity.sequence);
        if (!record || record.pending || record.identity.publicationMode !== '创建星图' ||
            record.identity.taskId || record.receipts['task-published'] || record.verifiedOrder) continue;
        waitingSpace = customerOrderSpaceFor(record);
      } else if (item.capacityUntil !== item.notBefore) continue;
      if (capacitySpaceName(waitingSpace) !== space) continue;
      item.notBefore = checkedAt;
      remaining--;
    }
    if (remaining !== closed) saveState(path, { requests: queue });
  }

  let pendingWake = Promise.resolve();
  function wakeCapacityWaiters(space, closed) {
    const queue = requests();
    const checkedAt = now();
    if (!queue.some(item => item.capacityRetries && !item.pid && !item.blocked && item.notBefore > checkedAt)) return;
    if (readRows !== readSheetTriggers) {
      applyCapacityWakeup(space, closed, readRows());
      return;
    }
    pendingWake = pendingWake.then(async () => {
      applyCapacityWakeup(space, closed, await readRowsAsync());
    }).catch(error => console.warn('释放页面唤醒检查未完成：', error.message));
  }

  function putRequest(request, id = request.event.id) {
    const next = requests().filter(item => item.event.id !== id);
    if (request) next.push(request);
    if (next.length) saveState(path, { requests: next });
    else unlinkSync(path);
  }

  function verifyProtection(sheetId) {
    if (!authorized(sheetId)) throw new Error('回写列缺少已核实的编辑保护，暂停接单');
  }

  async function verifyProtectionAsync(sheetId) {
    if (!await authorizedAsync(sheetId)) throw new Error('回写列缺少已核实的编辑保护，暂停接单');
  }

  async function batchAuthorized(protection, sheetId) {
    if (!protection.has(sheetId)) {
      try {
        protection.set(sheetId, await authorizedAsync(sheetId));
      } catch (error) {
        console.warn(`子表 ${sheetId} 编辑保护暂时无法核对：${error.message}`);
        protection.set(sheetId, false);
      }
    }
    return protection.get(sheetId);
  }

  function update(identity, result, current = findSameRegistration(readRows(), identity)) {
    if (current.result === result) return current;
    write(current.row, result, current.sheetId);
    const verified = findSameRegistration(readRows(), identity);
    if (verified.result !== result) throw new Error('触发结果未通过飞书回读');
    return verified;
  }

  async function updateAsync(identity, result, current) {
    current ??= findSameRegistration(await readRowsAsync(), identity);
    if (current.result === result) return current;
    await writeAsync(current.row, result, current.sheetId);
    const verified = findSameRegistration(await readRowsAsync(), identity);
    if (verified.result !== result) throw new Error('触发结果未通过飞书回读');
    return verified;
  }

  // A display-only write must never replay or interrupt a business submission, nor force a full-workbook readback.
  function showResult(identity, value, current) {
    try {
      const target = current ?? findSameRegistration(readRows(), identity);
      if (target.result === value) return;
      if (write === writeSheetTrigger && Number.isInteger(target.resultIndex)) {
        writeProgressBatch([{ row: target, result: value }]);
      } else {
        write(target.row, value, target.sheetId);
      }
    } catch (error) {
      console.warn('触发结果未同步：', error.message);
    }
  }

  async function showResultAsync(identity, value, current) {
    try {
      const target = current ?? findSameRegistration(await readRowsAsync(), identity);
      if (target.result === value) return;
      if (write === writeSheetTrigger && Number.isInteger(target.resultIndex)) {
        await writeProgressBatchAsync([{ row: target, result: value }]);
      } else {
        await writeAsync(target.row, value, target.sheetId);
      }
    } catch (error) {
      console.warn('触发结果未同步：', error.message);
    }
  }

  function rowForConsumed(rows, item) {
    const local = rows.filter(row => sameSheet(row, item.identity));
    return local.find(row => String(row.videoId) === item.identity.videoId && row.sequence === item.identity.sequence) ??
      local.find(row => row.row === item.row);
  }

  function availableClicks(rows) {
    const consumed = readState(consumedPath, []);
    const checkedRows = new Set();
    const held = consumed.filter(item => {
      const live = rowForConsumed(rows, item);
      if (!live) return true;
      if (live.checked) {
        if (item.halted && !live.status && !live.orderId) {
          const filledMissingMode = !item.identity.publicationMode && Boolean(live.publicationMode);
          const filledMissingAi = live.result === R.ai && ['是', '否'].includes(live.aiGenerated);
          const liveVideoText = String(live.videoId ?? '').trim();
          const prevVideoText = String(item.identity.videoId ?? '').trim();
          const filledMissingVideo = !/^\d+$/.test(prevVideoText) && /^\d+$/.test(liveVideoText);
          const fixedPrecheckVideo = isSourcePauseResult(live.result) && /^\d+$/.test(liveVideoText) &&
            liveVideoText !== prevVideoText && live.sequence === item.identity.sequence;
          const fixedPrecheckName = isSourcePauseResult(live.result) &&
            Boolean(live.name?.trim()) && live.name !== item.identity.name;
          const liveTaskText = String(live.taskId ?? '').trim();
          const prevTaskText = String(item.identity.taskId ?? '').trim();
          const fixedExistingTaskId = live.publicationMode === '已有星图' &&
            /^\d+$/.test(liveTaskText) && liveTaskText !== prevTaskText;
          if (filledMissingMode || filledMissingAi || filledMissingVideo || fixedPrecheckVideo || fixedPrecheckName || fixedExistingTaskId) {
            return false;
          }
        }
        checkedRows.add(live);
        return true;
      }
      return false;
    });
    if (held.length !== consumed.length) saveState(consumedPath, held);
    return rows.filter(row => row.checked && !checkedRows.has(row) && !waitingForWorkEvidence(row));
  }

  function resolveLiveRequest(rows, request) {
    try {
      const live = findSameRegistration(rows, request.identity);
      if (!waitingForWorkEvidence(live)) return live;
      putRequest(null, request.event.id);
      return null;
    } catch {
      // A moved record can still be located by its identity. Never transfer an old click to edited data.
      const suspect = rows.filter(entry => sameSheet(entry, request.identity) && entry.checked &&
        (entry.row === request.row || (claimedTrigger(entry.result) || entry.result === '已排队')));
      if (suspect.length && !request.blocked) {
        putRequest({ ...request, blocked: true, identityBlocked: true });
        console.warn(`飞书第 ${request.row} 行暂未唯一匹配原登记，暂停并等待复核`);
      }
      if (!suspect.length) putRequest(null, request.event.id);
      return null;
    }
  }

  function recoverRequestName(request, corrected) {
    try {
      workflow.execute('recover-name', { identity: request.identity });
      return true;
    } catch (error) {
      // Keep the original click and journal intact. Recheck this row on the next watch.
      console.warn(`${corrected.identity.category}第${request.row}行名称校正待核对：${error.message}`);
      if (!request.identityBlocked) putRequest({ ...request, blocked: true, identityBlocked: true });
      return false;
    }
  }

  function liveRequest(rows, request) {
    const corrected = correctedEyeIdentity(request.identity, dirname(path));
    if (corrected) {
      // Complete any interrupted journaled write before updating the claimed click.
      if (corrected.pending && !recoverRequestName(request, corrected)) return null;
      Object.assign(request.identity, corrected.identity);
      putRequest(request);
      rows = readRows();
    }
    return resolveLiveRequest(rows, request);
  }

  async function liveRequestAsync(rows, request) {
    const corrected = correctedEyeIdentity(request.identity, dirname(path));
    if (corrected) {
      if (corrected.pending && !recoverRequestName(request, corrected)) return null;
      Object.assign(request.identity, corrected.identity);
      putRequest(request);
      rows = await readRowsAsync();
    }
    return resolveLiveRequest(rows, request);
  }

  function watch() {
    if (inQuietWindow()) return [];
    const worker = readState(workerPath, null);
    if (worker && processAlive(worker.pid)) return [];
    if (worker) unlinkSync(workerPath);
    const release = claimWorker(workerPath, 'watch');
    if (!release) return [];
    try {
      const events = watchPending();
      // Resend with the same ID if a worker stopped before the hub received its review event.
      for (const job of republishJobs().filter(item => item.phase === 'review' &&
          item.review && now() - item.reviewDispatchedAt >= 5 * 60_000)) {
        events.push(job.review);
        recordRepublish(job, { ...job, reviewDispatchedAt: now() });
      }
      return events;
    } finally {
      release();
    }
  }

  function dispatch(request) {
    const dispatchedAt = now();
    if (request.dispatchedAt == null || dispatchedAt - request.dispatchedAt >= 60_000) {
      const renewed = { ...request, dispatchedAt, event: { ...request.event, id: randomUUID() } };
      saveState(path, { requests: requests().map(item => item.event.id === request.event.id ? renewed : item) });
      return { ...renewed.event, subject: `row-${request.row}` };
    }
    return { ...request.event, subject: `row-${request.row}` };
  }

  function watchPending() {
    const rows = readRows();
    acceptRepublish(rows);
    const queue = republishJobs();
    const dispatchedAt = now();
    const renewed = queue.map(job => {
      if (!runnableRepublish(job) || dispatchedAt - (job.dispatchedAt ?? -Infinity) < 60_000) return job;
      return { ...job, dispatchedAt, event: { ...job.event, id: randomUUID() } };
    });
    if (renewed.some((job, index) => job !== queue[index])) saveState(republishPath, renewed);
    const republishEvents = renewed.filter(runnableRepublish).map(job => job.event);
    if (republishEvents.length) return republishEvents;
    availableClicks(rows);
    // The worker lease covers the batch. Ego can keep its Node PID alive after the batch ends.
    for (const request of requests().filter(item => item.identityBlocked || item.pid && !item.blocked)) {
      const current = liveRequest(rows, request);
      if (!current) continue;
      if (request.identityBlocked && !current.checked) {
        putRequest(null, request.event.id);
        continue;
      }
      if (finalPublication(current.status)) {
        try {
          current.result = update(request.identity, finishedResult(current.status), current).result;
        } catch (error) {
          console.warn(`飞书第 ${current.row} 行完成状态将重新核对：${error.message}`);
          continue;
        }
        putRequest(null, request.event.id);
        continue;
      }
      const interrupts = (request.workerInterrupts ?? 0) + 1;
      if (interrupts <= 2) {
        const { pid, dispatchedAt, blocked, identityBlocked, ...resumable } = request;
        putRequest({
          ...resumable,
          workerInterrupts: interrupts,
          notBefore: now(),
          event: { ...request.event, id: randomUUID() },
        }, request.event.id);
        continue;
      }
      const consumed = readState(consumedPath, []);
      const retryAfter = now() + 15 * 60_000;
      if (consumed.some(item => rowForConsumed([current], item))) {
        saveState(consumedPath, consumed.map(item =>
          rowForConsumed([current], item) ? { ...item, halted: true, retryAfter } : item));
      } else {
        saveState(consumedPath, [...consumed, { identity: request.identity, row: current.row, halted: true, retryAfter }]);
      }
      putRequest(null, request.event.id);
      showResult(request.identity, R.interrupted, current);
      return [reportOrderException(request, current.row, { stage: 'worker-interrupted', status: current.status,
        automaticRetry: true, error: '执行进程连续中断，15 分钟冷却后按原勾选与回执自动续跑' })];
    }
    for (const file of resumeFiles()) {
      const { targets, options } = readState(file);
      restoreRequests(rows, targets, options);
      unlinkSync(file);
    }
    // Automatically re-enqueue checked, non-halted paused or interrupted orders so transient stops never freeze the sheet.
    const consumedEntries = readState(consumedPath, []);
    const activeQueued = requests();
    const recoverable = rows.filter(row => {
      if (!row.checked || row.result === R.insufficientBalance || !isAutoRecoverableResult(row.result)) return false;
      if (row.status && row.status !== '待发布') return false;
      if (!['是', '否'].includes(row.aiGenerated) || waitsForTaskId(row)) return false;
      if (!/^\d+$/.test(String(row.videoId ?? '').trim())) return false;
      if (activeQueued.some(item => rowForConsumed([row], item))) return false;
      const previous = consumedEntries.find(item => rowForConsumed([row], item));
      return Boolean(previous && !previous.balanceWait &&
        (!previous.halted || (previous.retryAfter != null && previous.retryAfter <= now())));
    });
    if (recoverable.length) restoreRequests(rows, recoverable.map(({ sheetId, row, videoId }) =>
      ({ sheetId, row, videoId: String(videoId) })));
    let enrollment;
    for (const queued of requests()) {
      if (queued.pid && !queued.blocked) continue;
      const live = liveRequest(rows, queued);
      if (!live) continue;
      if (!live.checked) {
        putRequest(null, queued.event.id);
        continue;
      }
      if (!queued.pid && finalPublication(live.status)) {
        update(queued.identity, finishedResult(live.status), live);
        putRequest(null, queued.event.id);
        continue;
      }
      if (queued.blocked || queued.notBefore > now()) continue;
      if (enrollmentRecheck(queued, live)) {
        enrollment ??= { queued, live };
        continue;
      }
      verifyProtection(live.sheetId);
      return [dispatch(queued)];
    }

    const event = enrollment ? enqueue(rows, row => !finalPublication(row.status), false) : enqueue(rows);
    if (!event && enrollment) {
      verifyProtection(enrollment.live.sheetId);
      const { queued } = enrollment;
      return [dispatch(queued)];
    }
    if (!event) {
      const missing = availableClicks(rows).find(row => waitsForTaskId(row) && !row.result);
      if (missing && authorized(missing.sheetId)) showResult(missing, R.waitingId, missing);
    }
    return event ? [event] : [];
  }

  function selectEnqueueCandidates(rows, matches, busyLoad) {
    const queued = requests();
    const checked = availableClicks(rows).filter(row => matches(row) && !waitsForTaskId(row) &&
      !queued.some(request => rowForConsumed([row], request)) && !(finalPublication(row.status) && finishedTrigger(row.result)));
    if (!checked.length) return [];
    function priority(row) {
      if (claimedTrigger(row.result) && (!row.status || row.status === '待发布')) return 0;
      if (!row.status) return 1;
      if (row.status === '待发布') return 2;
      return 3;
    }
    const lastServed = new Map();
    readState(consumedPath, []).forEach((item, index) => lastServed.set(item.identity.category, index));
    return checked.sort((a, b) => priority(a) - priority(b) ||
      (busyLoad ? (busyLoad.get(a.category) ?? 0) - (busyLoad.get(b.category) ?? 0) : 0) ||
      (lastServed.get(a.category) ?? -1) - (lastServed.get(b.category) ?? -1));
  }

  function recordEnqueuedEntry(rows, entry) {
    const { sequence, name, category, publicationMode, taskId } = entry;
    const identity = { sequence, videoId: String(entry.videoId), name, category, publicationMode, taskId, sheetId: entry.sheetId };
    // A click must resolve back to this exact row. Never guess which duplicate to use.
    try {
      if (findSameRegistration(rows, identity) !== entry) return null;
    } catch (error) {
      console.warn(`跳过${category}第${entry.row}行（成片 ${identity.videoId}）：${error.message}`);
      return null;
    }
    const id = randomUUID();
    const event = { id, type: eventType, subject: `row-${entry.row}`, summary: `飞书登记表第 ${entry.row} 行勾选了启动星图` };
    return { identity, event };
  }

  function enqueue(rows, matches = () => true, strict = true, batchProtection, busyLoad) {
    const candidates = selectEnqueueCandidates(rows, matches, busyLoad);
    if (!candidates.length) return null;
    // A blocked checkbox in one tab must not hold up authorized tabs.
    const protection = batchProtection ?? new Map();
    let entry, request;
    for (const row of candidates) {
      if (!protection.has(row.sheetId)) protection.set(row.sheetId, authorized(row.sheetId));
      if (!protection.get(row.sheetId)) continue;
      request = recordEnqueuedEntry(rows, row);
      if (request) { entry = row; break; }
    }
    if (!entry && strict && !candidates.some(row => protection.get(row.sheetId))) throw new Error('回写列缺少已核实的编辑保护，暂停接单');
    if (!entry) return null;
    const { identity, event } = request;
    if (!batchProtection) update(identity, finalPublication(entry.status) ? finishedResult(entry.status) : R.queued, entry);
    putRequest({ identity, event, row: entry.row, dispatchedAt: now() });
    return event;
  }

  async function enqueueAsync(rows, matches = () => true, strict = true, batchProtection, busyLoad) {
    const candidates = selectEnqueueCandidates(rows, matches, busyLoad);
    if (!candidates.length) return null;
    const protection = batchProtection ?? new Map();
    let entry, request;
    for (const row of candidates) {
      if (!await batchAuthorized(protection, row.sheetId)) continue;
      request = recordEnqueuedEntry(rows, row);
      if (request) { entry = row; break; }
    }
    if (!entry && strict && !candidates.some(row => protection.get(row.sheetId))) throw new Error('回写列缺少已核实的编辑保护，暂停接单');
    if (!entry) return null;
    const { identity, event } = request;
    if (!batchProtection) await updateAsync(identity, finalPublication(entry.status) ? finishedResult(entry.status) : R.queued, entry);
    putRequest({ identity, event, row: entry.row, dispatchedAt: now() });
    return event;
  }

  function resumeFiles() {
    try {
      return readdirSync(resumeInbox).filter(name => name.endsWith('.json')).map(name => join(resumeInbox, name));
    } catch (error) {
      if (error.code === 'ENOENT') return [];
      throw error;
    }
  }

  function resumeReceived(targets, options = {}) {
    const release = claimWorker(workerPath, 'resume');
    if (!release) {
      saveState(join(resumeInbox, randomUUID() + '.json'), { targets, options });
      return { accepted: targets, resumed: [], skipped: [] };
    }
    try {
      return restoreRequests(readRows(), targets, options);
    } finally {
      release();
    }
  }

  // Caller holds the queue lease, including the periodic watcher.
  function restoreRequests(rows, targets, { retryCapacity = false, retryClaim = false, retryPreheat = false,
    retryUpload = false, rebind = false, protection, balanceRecovery = false } = {}) {
    const queued = requests();
    const consumed = readState(consumedPath, []);
    const verifiedSheets = new Set();
    const resumed = [];
    const skipped = [];
    for (const target of targets) {
      const entry = rows.find(row => row.sheetId === target.sheetId && row.row === target.row &&
        String(row.videoId) === target.videoId);
      const republishQueue = target.reviewId ? republishJobs() : [];
      const republish = republishQueue.find(job => job.phase === 'review' && job.reviewId === target.reviewId);
      if (republish) {
        const matches = rows.filter(row => sameRepublishOrder(row, republish.entry));
        if (entry && matches.length === 1 && matches[0] === entry && !entry.republishAction &&
            String(entry.videoId) === String(republish.entry.videoId) && entry.name === republish.entry.name &&
            !republishQueue.some(job => job !== republish && sameRepublishOrder(entry, job.entry))) {
          recordRepublish(republish, { ...republish, phase: 'queued', reviewed: true,
            dispatchedAt: undefined, event: { ...republish.event, id: randomUUID() } });
          resumed.push(target);
        } else {
          skipped.push(target);
        }
        continue;
      }
      if (entry && waitingForWorkEvidence(entry)) {
        skipped.push(target);
        continue;
      }
      const previous = entry && consumed.find(item => rowForConsumed([entry], item));
      const existing = entry && queued.find(item => rowForConsumed([entry], item));
      if (rebind && !target.reviewId) {
        const canRebind = Boolean(entry?.checked && !finalPublication(entry.status) &&
          ['是', '否'].includes(entry.aiGenerated) && !waitsForTaskId(entry) &&
          (!existing || existing.blocked));
        if (!canRebind) {
          skipped.push(target);
          continue;
        }
        try {
          if (!verifiedSheets.has(entry.sheetId)) {
            if (!protection) verifyProtection(entry.sheetId);
            else if (!protection.get(entry.sheetId)) throw new Error('回写列缺少已核实的编辑保护，暂停接单');
            verifiedSheets.add(entry.sheetId);
          }
        } catch (error) {
          skipped.push({ ...target, reason: error.message });
          continue;
        }
        const liveIdentity = {
          sequence: entry.sequence,
          videoId: String(entry.videoId),
          name: entry.name,
          category: entry.category,
          publicationMode: entry.publicationMode,
          taskId: entry.taskId,
          sheetId: entry.sheetId,
        };
        if (existing) {
          const idx = queued.indexOf(existing);
          if (idx >= 0) queued.splice(idx, 1);
        }
        if (previous) {
          previous.identity = liveIdentity;
          previous.row = entry.row;
          delete previous.halted;
          delete previous.recovery;
          delete previous.retryAfter;
          delete previous.autoCooldowns;
          delete previous.balanceWait;
        } else {
          consumed.push({ identity: liveIdentity, row: entry.row });
        }
        const event = { id: randomUUID(), type: eventType, subject: `row-${entry.row}`,
          summary: `飞书登记表第 ${entry.row} 行按当前登记核准恢复` };
        queued.push({ identity: liveIdentity, event, row: entry.row });
        resumed.push(target);
        continue;
      }
      const recovery = target.reviewId && previous?.recovery;
      if (target.reviewId && (!previous?.halted || recovery?.reviewId !== target.reviewId ||
          !isTriggerSheet(target.sheetId) || existing || (entry.status && entry.status !== '待发布'))) {
        skipped.push(target);
        continue;
      }
      const expediteCapacity = retryCapacity && existing && !existing.pid && !existing.blocked && entry.result === R.capacity &&
        existing.capacityRetries && existing.capacityUntil === existing.notBefore && existing.notBefore > now();
      const expeditePreheat = retryPreheat && existing && !existing.pid && !existing.blocked && entry.result === R.preheat &&
        Boolean(existing.preheatChecks) && existing.notBefore > now();
      const expediteUpload = retryUpload && existing && !existing.pid && !existing.blocked &&
        entry.result === R.preview && Boolean(existing.uploadRetries) && existing.notBefore > now();
      const expedite = expediteCapacity || expeditePreheat || expediteUpload;
      const reclaim = retryClaim && existing?.blocked && !existing.pid && entry?.result === R.queued;
      if (!entry?.checked || !claimedTrigger(entry.result) || finalPublication(entry.status) ||
          !['是', '否'].includes(entry.aiGenerated) || waitsForTaskId(entry) ||
          !previous || (existing && !expedite && !reclaim)) {
        skipped.push(target);
        continue;
      }
      try {
        const correctedPrev = previous && correctedEyeIdentity(previous.identity);
        if (correctedPrev) {
          if (correctedPrev.pending) workflow.execute('recover-name', { identity: previous.identity });
          Object.assign(previous.identity, correctedPrev.identity);
        }
        if (findSameRegistration(rows, previous.identity) !== entry) throw new Error('原领取回执与指定行不符');
        if (existing && findSameRegistration(rows, existing.identity) !== entry) throw new Error('原请求与当前登记行不符');
        if (!verifiedSheets.has(entry.sheetId)) {
          if (!protection) verifyProtection(entry.sheetId);
          else if (!protection.get(entry.sheetId)) throw new Error('回写列缺少已核实的编辑保护，暂停接单');
          verifiedSheets.add(entry.sheetId);
        }
      } catch (error) {
        skipped.push({ ...target, reason: error.message });
        continue;
      }
      if (expedite || reclaim) {
        if (reclaim) {
          delete existing.blocked;
          existing.event = { ...existing.event, id: randomUUID() };
        }
        if (expeditePreheat) {
          delete existing.preheatChecks;
          delete existing.capacityRetries;
          delete existing.capacityUntil;
          delete existing.capacitySpace;
          delete existing.dispatchedAt;
        }
        existing.notBefore = now();
        resumed.push(target);
        continue;
      }
      const event = { id: randomUUID(), type: eventType, subject: `row-${entry.row}`,
        summary: `飞书登记表第 ${entry.row} 行按原勾选和回执恢复` };
      const syncAction = !recovery && previous.recovery?.action === 'sync-ids' ? 'sync-ids' : undefined;
      const verifyPostOnly = (recovery?.action ?? previous.recovery?.action) === 'verify-post';
      if (!balanceRecovery) {
        delete previous.halted;
        delete previous.recovery;
        delete previous.retryAfter;
        delete previous.balanceWait;
        if (!target.reviewId && (retryCapacity || retryPreheat || retryUpload)) delete previous.autoCooldowns;
      }
      queued.push({ identity: previous.identity, event, row: entry.row,
        ...(recovery ? { reviewRecovery: recovery.action } : syncAction ? { reviewRecovery: syncAction } : {}),
        ...(verifyPostOnly ? { postChecks: 1 } : {}),
        ...(balanceRecovery ? { balanceRecovery: true } : {}) });
      resumed.push(target);
    }
    if (resumed.length) {
      saveState(consumedPath, consumed);
      saveState(path, { requests: queued });
    }
    if (resumed.length && !protection) {
      const batchChanges = [];
      for (const target of resumed) {
        const entry = rows.find(row => row.sheetId === target.sheetId && row.row === target.row &&
          String(row.videoId) === target.videoId);
        const request = queued.find(item => item.row === target.row && item.identity.sheetId === target.sheetId &&
          item.identity.videoId === target.videoId);
        if (!request) continue;
        if (write === writeSheetTrigger && entry && Number.isInteger(entry.resultIndex)) {
          if (entry.result !== R.queued) batchChanges.push({ row: entry, result: R.queued });
        } else {
          showResult(request.identity, R.queued, entry);
        }
      }
      if (batchChanges.length) {
        try { writeProgressBatch(batchChanges); } catch (error) { console.warn('批量恢复状态未同步：', error.message); }
      }
    }
    return { resumed, skipped };
  }

  async function processRequest(id, displays, batched, batchRows, waitForProgress) {
    const request = requests().find(item => item.event.id === id);
    if (!request || request.pid || request.blocked || request.notBefore > now()) return { status: '该请求已处理或已取消' };
    try {
      return await processClaimedRequest(request, displays, batched, batchRows, waitForProgress);
    } catch (error) {
      if (!isTransientFeishuError(error)) throw error;
      displays?.delete(id);
      await waitForProgress?.();
      const { pid, ...waiting } = request;
      const failures = (request.feishuRetries ?? 0) + 1;
      const minutes = failures === 1 ? 1 : 5;
      putRequest({ ...waiting, feishuRetries: failures, notBefore: now() + minutes * 60_000,
        event: { ...request.event, id: randomUUID() } }, id);
      // A second read may fail too. The durable request already retains the original click.
      try {
        const current = findSameRegistration(await readRowsAsync(), request.identity);
        if (current.checked && !finalPublication(current.status)) await showResultAsync(request.identity, R.feishuRetry, current);
      } catch (readError) {
        console.warn('飞书暂不可回读，已保留原单重试：', readError.message);
      }
      return { row: request.row, status: `飞书暂时不可用，${minutes} 分钟后按原单核验回写`,
        ...(failures === 3 ? { review: reportOrderException(request, request.row, {
          stage: 'feishu-read-write', automaticRetry: true, error: '飞书连续三次暂时不可用，原单仍保留定时回读',
        }) } : {}) };
    }
  }

  async function processClaimedRequest(request, displays, batched, batchRows, waitForProgress) {
    const id = request.event.id;
    if (inQuietWindow()) {
      putRequest({ ...request, notBefore: nextXingtuOpenTime(now()), event: { ...request.event, id: randomUUID() } }, id);
      return { row: request.row, status: '夜间休眠时段（00:00–10:00），10:00 后自动续办' };
    }
    const { identity } = request;
    if (!batched) await verifyProtectionAsync(identity.sheetId);
    const initialRows = batched ? batchRows : await readRowsAsync();
    const live = batched ?? await liveRequestAsync(initialRows, request);
    if (!live?.checked) return { status: '已取消' };
    putRequest({ ...request, pid: process.pid });
    let claimed;
    try {
      claimed = batched ?? await updateAsync(identity, finalPublication(live.status) ? finishedResult(live.status) : R.queued);
    } catch (error) {
      if (isTransientFeishuError(error)) throw error;
      putRequest({ ...request, blocked: true });
      throw error;
    }
    if (!claimed.checked) {
      putRequest(null, id);
      return { status: '已取消' };
    }
    const initialName = identity.name;
    // Consume the authorized click before an external submission to prevent duplicate orders.
    const consumed = readState(consumedPath, []);
    if (!consumed.some(item => rowForConsumed([claimed], item))) saveState(consumedPath, [...consumed, { identity, row: claimed.row }]);

    let result;
    let browserTimeout = false;
    let requiredBalance;
    const timings = [];
    let attempted = false;
    let publicationStarted = false;
    let stageDisplayChain = Promise.resolve();
    try {
      if (finalPublication(claimed.status)) {
        result = { status: claimed.status === '已投稿' ? '已有投稿记录' : claimed.status };
      } else if (claimed.status && claimed.status !== '待发布') {
        result = { status: `当前流程状态为「${claimed.status}」，请核对` };
      } else if (!['是', '否'].includes(claimed.aiGenerated)) {
        result = { status: '请填写「是否含AI生成」，取消勾选后重试' };
      } else if (!/^\d+$/.test(String(claimed.videoId ?? '').trim())) {
        result = { status: '请填写有效的「红魔方成片 ID」，取消勾选后重试', next: 'source-verified' };
      } else {
        videoIdFrom(claimed.videoId);
        const allRows = initialRows ?? [claimed];
        const sameSheetRows = allRows.filter(row => sameSheet(row, claimed));
        const duplicates = sameSheetRows.filter(row => row.row !== claimed.row && String(row.videoId) === String(claimed.videoId));
        const exactPostedDup = !claimed.status && duplicates.find(row =>
          Boolean(row.status) && !isRejectedPublicationStatus(row.status) &&
          String(row.name ?? '').trim() === String(claimed.name ?? '').trim());
        const diffNameDup = !claimed.status && !exactPostedDup && duplicates.find(row =>
          String(row.name ?? '').trim() && String(claimed.name ?? '').trim() &&
          String(row.name ?? '').trim() !== String(claimed.name ?? '').trim());
        const ledgerDir = path === queuePath ? dirname(path) : null;
        // A moved video can retain a paid order after its old sheet cells were cleared.
        const priorOrder = !claimed.status && !claimed.orderId && claimed.taskId &&
          readState(join(dirname(path), 'receipt.json'), {}).inProgress?.find(record => {
            const old = record.identity;
            const task = record.receipts?.ordered?.taskId ?? record.verifiedOrder?.taskId ?? old?.taskId;
            return old && sameSheet(old, claimed) && String(old.videoId).trim() === String(claimed.videoId).trim() &&
              (record.receipts?.ordered || record.verifiedOrder || record.pending?.stage === 'ordered') &&
              task && String(task) !== String(claimed.taskId);
          });
        if (priorOrder) {
          result = { status: `已暂停｜同成片在其他任务有下单记录，请核对原第${priorOrder.identity.row}行`, next: 'ordered' };
        } else if (exactPostedDup) {
          result = {
            status: `已暂停｜成片ID ${claimed.videoId} 与本表第${exactPostedDup.row}行重复（${exactPostedDup.status}）`,
            next: 'source-verified',
          };
        } else if (claimed.publicationMode === '已有星图' && !claimed.status && !claimed.orderId &&
            claimed.taskId && write === writeSheetTrigger &&
            isTaskOccupiedInLedger(ledgerDir, claimed.category, claimed.taskId, claimed.videoId)) {
          await clearOccupiedTaskIdAsync(identity, claimed.row);
          putRequest(null, id);
          saveState(consumedPath, readState(consumedPath, []).filter(item => !rowForConsumed([claimed], item)));
          return { row: claimed.row, status: '原星图任务ID已被同品类其他作品占用，已自动清空等待新任务ID' };
        } else {
          if (diffNameDup && write === writeSheetTrigger && !claimed.orderId) {
            const resolved = await resolveApiVideoByName(claimed.name);
            if (resolved?.videoId && !sameSheetRows.some(row => String(row.videoId) === resolved.videoId)) {
              const oldId = identity.videoId;
              claimed = await correctSourceVideoIdAsync(identity, resolved.videoId);
              identity.videoId = resolved.videoId;
              putRequest({ ...request, identity, pid: process.pid });
              saveState(consumedPath, readState(consumedPath, []).map(item =>
                item.row === claimed.row && item.identity?.sheetId === identity.sheetId && item.identity?.videoId === oldId
                  ? { ...item, identity }
                  : item));
            }
          }
          attempted = true;
          if (request.reviewRecovery === 'sync-ids') {
            await workflow.executeAsync('sync-ids', { identity, row: claimed.row });
          }
          let lastDisplay = claimed.result;
          const options = { identity, through: '已投稿',
            allow: request.postChecks || request.timeoutStage === 'verify-post' ? [] : [...allow],
            creatorLimitReached,
            canRetryPublication: async () => !inQuietWindow() && findSameRegistration(await readRowsAsync(), identity).checked,
            onStage(stage) {
              if (request.balanceRecovery && ['video-ready', 'publish-begin', 'posted', 'publish-writeback'].includes(stage)) {
                delete request.balanceRecovery;
                const active = requests().find(item => item.event.id === id);
                if (active) {
                  delete active.balanceRecovery;
                  putRequest(active);
                }
              }
              if (stage === 'posted' || stage === 'publish-writeback') publicationStarted = true;
              const display = progressByStage[stage];
              if (display && display !== lastDisplay) {
                if (displays) displays.set(id, { identity, result: display });
                else if (readRows !== readSheetTriggers) showResult(identity, display);
                else stageDisplayChain = stageDisplayChain.then(() => showResultAsync(identity, display));
                lastDisplay = display;
              }
            },
            onPagesReleased: wakeCapacityWaiters,
            onTiming: (stage, ms) => timings.push({ stage, ms }) };
          for (let attempt = 0; attempt < 2; attempt++) {
            try {
              result = await run(options);
              if (publicationStarted || result.status !== '待核实' || result.reason === '同单视频预览尚未就绪') break;
            } catch (error) {
              if (publicationStarted || attempt || !transientBrowserError.test(error.message)) throw error;
            }
            if (attempt === 0) {
              await wait(3000);
              if (!findSameRegistration(await readRowsAsync(), identity).checked) {
                result = { status: '已取消' };
                attempted = false;
                break;
              }
            }
          }
        }
      }
    } catch (error) {
      if (isTransientFeishuError(error)) throw error;
      browserTimeout = pageTimeout.test(error.message) || interruptedPage.test(error.message);
      if (isInsufficientCustomerBalanceError(error)) {
        for (let cause = error; cause && requiredBalance == null; cause = cause.cause) {
          if (Number.isFinite(cause.requiredBalance) && cause.requiredBalance > 0) requiredBalance = cause.requiredBalance;
        }
      }
      result = { status: `暂停，请核对：${error.message}` };
    }
    await Promise.all([stageDisplayChain, pendingWake]);

    displays?.delete(id);
    await waitForProgress?.();
    let summary = result.platformStatus ? `${result.status}｜${result.platformStatus}` : result.status ?? result.outcome;
    if (!summary) summary = '流程暂停，请核对后台回执';
    if (result.next && !['done', 'posted'].includes(result.next)) {
      const steps = { 'source-verified': '成片核对', 'form-ready': '准备发布表单', 'task-published': '发布星图任务',
        assigned: '平台派单', enrolled: '达人报名', ordered: '客户下单', 'video-ready': '视频上传',
        writeback: '回写登记表' };
      summary += steps[result.next] ? `｜${steps[result.next]}` : '';
    }
    const pendingNameSync = correctedEyeIdentity(identity);
    if (pendingNameSync) {
      if (pendingNameSync.pending) await workflow.executeAsync('recover-name', { identity });
      Object.assign(identity, pendingNameSync.identity);
    }
    const finalRows = await readRowsAsync();
    let final;
    try {
      final = findSameRegistration(finalRows, identity);
    } catch {
      // A concurrent sheet edit can temporarily hide the original row. Require
      // an exact match on a fresh read before writing back or resuming the order.
      await wait(1500);
      final = findSameRegistration(await readRowsAsync(), identity);
    }
    if (identity.name !== initialName) {
      const syncedConsumed = readState(consumedPath, []);
      if (syncedConsumed.some(item => rowForConsumed([final], item))) {
        saveState(consumedPath, syncedConsumed.map(item =>
          rowForConsumed([final], item) ? { ...item, identity } : item));
      }
    }
    if (finalPublication(final.status)) await updateAsync(identity, finishedResult(final.status), final);
    if (write === writeSheetTrigger && final.publicationMode === '已有星图' && !final.status && !final.orderId &&
        final.taskId && /平台已有作品，待核对是否对应本单|平台已有同单投稿/.test(summary)) {
      await clearOccupiedTaskIdAsync(identity, final.row);
      putRequest(null, id);
      saveState(consumedPath, readState(consumedPath, []).filter(item => !rowForConsumed([final], item)));
      return { row: final.row, status: '原星图任务ID在平台已有作品占用，已自动清空等待新任务ID', timings };
    }
    if (result.busyOrder && final.checked && !finalPublication(final.status)) {
      putRequest(waitingRequest(request, 'order-owner', {
        notBefore: now() + 15_000, event: { ...request.event, id: randomUUID() },
      }), id);
      return { row: final.row, status: result.status, timings };
    }
    if (result.dailyLimitReached && final.checked && !finalPublication(final.status)) {
      const notBefore = nextBeijingMorningTen(now());
      putRequest(waitingRequest(request, 'dailyLimit', {
        notBefore,
        event: { ...request.event, id: randomUUID() },
      }), id);
      await showResultAsync(identity, R.dailyLimit, final);
      return { row: final.row, status: '今日抖音投稿已达上限，次日 10:00 自动续发', timings };
    }
    if (result.status === '预热中' && result.next === 'enrolled' && final.checked && !final.status) {
      const checks = (request.preheatChecks ?? 0) + 1;
      const checkedAt = now();
      const minutes = Math.min(60, 5 * 2 ** Math.min(checks - 1, 4));
      const fallback = inQuietWindow() ? nextXingtuOpenTime(checkedAt) : checkedAt + minutes * 60_000;
      let notBefore = result.opensAt > checkedAt ? result.opensAt : fallback;
      if (quietHours && isXingtuQuietHours(notBefore)) notBefore = nextXingtuOpenTime(notBefore);
      putRequest(waitingRequest(request, 'preheat', {
        preheatChecks: checks, event: { ...request.event, id: randomUUID() }, notBefore,
      }), id);
      await showResultAsync(identity, R.preheat, final);
      return { row: final.row, status: '任务预热中｜等待开放达人报名', timings };
    }
    const capacityRetries = request.capacityRetries ?? 0;
    if (attempted && final.checked && !finalPublication(final.status) &&
        /Page budget reached/.test(summary)) {
      const minutes = [1, 5, 15, 30][Math.min(capacityRetries, 3)];
      const notBefore = now() + minutes * 60000;
      const capacitySpace = capacitySpaceName(summary.match(/in space\s+(.+)/u)?.[1]);
      putRequest(waitingRequest(request, 'capacity', { capacityRetries: capacityRetries + 1, notBefore,
        capacityUntil: notBefore, capacitySpace, event: { ...request.event, id: randomUUID() } }), id);
      await showResultAsync(identity, R.capacity, final);
      return { row: final.row, status: `页面暂满，${minutes} 分钟后按原单回执重试`, timings,
        ...(capacityRetries === 2 ? { review: reportOrderException(request, final.row, {
          stage: 'page-capacity', status: final.status, automaticRetry: true, error: summary.slice(0, 300),
        }) } : {}) };
    }
    const lockRetries = request.lockRetries ?? 0;
    if (attempted && final.checked && !finalPublication(final.status) &&
        lockRetries < 2 && workflowLockError.test(summary)) {
      const minutes = lockRetries ? 5 : 1;
      putRequest(waitingRequest(request, 'lock', { lockRetries: lockRetries + 1,
        notBefore: now() + minutes * 60_000, event: { ...request.event, id: randomUUID() } }), id);
      await showResultAsync(identity, R.lock, final);
      return { row: final.row, status: `回执写入繁忙，${minutes} 分钟后按原单回执重试`, timings };
    }
    const needsReview = attempted && final.checked && !finalPublication(final.status);
    let checkpoint;
    if (needsReview) {
      try {
        checkpoint = workflow.execute(final.status === '待发布' ? 'publish-status' : 'status', { row: final.row, identity });
      } catch {
        // The original error still belongs in the event if the checkpoint cannot be read.
      }
    }
    const posted = checkpoint?.receipt;
    const writebackRetries = request.writebackRetries ?? 0;
    if (needsReview && final.status === '待发布' && checkpoint?.next === 'publish-writeback' &&
        posted?.orderId && posted.orderId === final.orderId && posted.taskId === final.taskId &&
        posted.videoId && String(posted.videoId) === String(final.videoId) && /\bJSON\b/.test(summary) && writebackRetries < 2) {
      const minutes = writebackRetries ? 5 : 1;
      putRequest(waitingRequest(request, 'writeback', { writebackRetries: writebackRetries + 1, postChecks: 1,
        notBefore: now() + minutes * 60_000, event: { ...request.event, id: randomUUID() } }), id);
      await showResultAsync(identity, R.publish, final);
      return { row: final.row, status: `已有投稿回执，${minutes} 分钟后只重试回写`, timings };
    }
    const pendingPostVerification = Boolean(
      checkpoint?.next === 'verify-post' ||
      (final.status === '待发布' && checkpoint?.pending) ||
      (!checkpoint && publicationStarted)
    );
    const userControlled = userControlDiagnostic.test(summary);
    const loginRequired = /已暂停｜星图(?:达人|客户)账号|星图客户账号.*登录(?:失效|出现滑块|重登触发|未检测到)/.test(summary);
    const insufficientBalance = /星图客户账户余额不足/.test(summary);
    if (insufficientBalance && needsReview) {
      saveState(balanceCheckPath, { nextCheckAt: now() + balanceCheckIntervalMs });
    }
    // Other retries resume the durable checkpoint, which requires platform
    // evidence before a pending external submission can be retried.
    const timeoutRetries = request.timeoutStage === checkpoint?.next ? request.timeoutRetries ?? 0 : 0;
    if (!request.reviewRecovery && browserTimeout && !userControlled && !loginRequired && !insufficientBalance && needsReview &&
        checkpoint?.next && !pendingPostVerification && timeoutRetries < 2) {
      const stage = checkpoint.next;
      const minutes = timeoutRetries ? 5 : 1;
      putRequest(waitingRequest(request, 'pageRetry', { timeoutStage: stage, timeoutRetries: timeoutRetries + 1,
        notBefore: now() + minutes * 60_000, event: { ...request.event, id: randomUUID() } }), id);
      await showResultAsync(identity, R.pageRetry, final);
      return { row: final.row, status: `页面超时，${minutes} 分钟后按原单回执续办`, timings };
    }
    const retries = request.uploadRetries ?? 0;
    const pendingUpload = checkpoint?.pending;
    const canResumeUpload = !pendingUpload ||
      (pendingUpload.stage === 'video-ready' && pendingUpload.attempt?.selected === true);
    const waitingForPreview = result.reason === '同单视频预览尚未就绪' && pendingUpload?.attempt?.selected === true;
    if (!request.reviewRecovery && final.checked && !final.status && retries < 2 && (transientBrowserError.test(summary) || waitingForPreview) &&
        checkpoint?.next === 'video-ready' && canResumeUpload &&
        (checkpoint.receipts?.ordered || checkpoint.verifiedOrder)) {
      const minutes = retries ? 5 : 1;
      putRequest(waitingRequest(request, 'preview', { uploadRetries: retries + 1,
        notBefore: now() + minutes * 60_000, event: { ...request.event, id: randomUUID() } }), id);
      await showResultAsync(identity, R.preview, final);
      return { row: final.row, status: `原单上传暂未就绪，${minutes} 分钟后重试（${retries + 1}/2）`, timings };
    }
    const uploadEditorRecoverable = Boolean(checkpoint?.next === 'video-ready' &&
      (checkpoint.receipts?.ordered || checkpoint.verifiedOrder) &&
      /星图没有返回新的抖音投稿窗口|page label not found:|cannot intercept a file chooser without a Page session|编辑器中未核实对应的星图任务和达人账号|未找到唯一话题候选 #\S+|话题 #\S+ 尚未生效|Selector input\[type="file"\] matched \d+ elements/.test(summary));
    const syncIdsRecoverable = Boolean(!checkpoint?.pending && checkpoint?.receipts?.['task-published'] &&
      /平台回执已保存，飞书 ID 同步未通过/.test(summary));
    const preCommitUiRecoverable = Boolean(checkpoint && !checkpoint.pending && !pendingPostVerification &&
      recoverablePreCommitUiRace.test(summary));
    const pendingPlatformRecheck = Boolean(checkpoint && pendingRecheckStatus.test(summary));
    const sourceSyncLag = Boolean(checkpoint && !checkpoint.pending && checkpoint.next === 'source-verified' &&
      /红魔方按成片 ID 未返回唯一匹配/.test(summary));
    const priorConsumed = readState(consumedPath, []).find(item => rowForConsumed([final], item));
    const priorCooldowns = priorConsumed?.autoCooldowns ?? 0;
    const allowPostVerifyCooldown = !pendingPostVerification || (Boolean(checkpoint) && priorCooldowns < 3);
    const allowPendingRecheckCooldown = !pendingPlatformRecheck || priorCooldowns < 3;
    const allowSourceSyncCooldown = !sourceSyncLag || priorCooldowns < 2;
    const canAutoCooldown = Boolean(needsReview && !insufficientBalance && isTriggerSheet(identity.sheetId) && checkpoint &&
      allowPostVerifyCooldown && allowPendingRecheckCooldown && allowSourceSyncCooldown &&
      (browserTimeout || transientBrowserError.test(summary) || uploadEditorRecoverable || syncIdsRecoverable ||
       workflowLockError.test(summary) || userControlled || loginRequired || preCommitUiRecoverable || pendingPlatformRecheck || sourceSyncLag));
    let recovery;
    if (!request.reviewRecovery && needsReview && !insufficientBalance && isTriggerSheet(identity.sheetId) && checkpoint && !loginRequired) {
      if (syncIdsRecoverable) {
        recovery = { reviewId: id + '-review', action: 'sync-ids' };
      } else if (pendingPostVerification && canAutoCooldown) {
        recovery = { reviewId: id + '-review', action: 'verify-post' };
      } else if (!pendingPostVerification && canAutoCooldown && !userControlled) {
        recovery = { reviewId: id + '-review', action: 'resume' };
      }
    }
    putRequest(null, id);
    let recordedAutoCooldowns;
    if (final.checked && !finalPublication(final.status)) {
      const latestConsumed = readState(consumedPath, []);
      if (latestConsumed.some(item => rowForConsumed([final], item))) {
        saveState(consumedPath, latestConsumed.map(item => {
          if (!rowForConsumed([final], item)) return item;
          const autoCooldowns = canAutoCooldown ? (item.autoCooldowns ?? 0) + 1 : item.autoCooldowns;
          if (canAutoCooldown) recordedAutoCooldowns = autoCooldowns;
          const baseMinutes = [3, 15, 30][Math.min((autoCooldowns ?? 1) - 1, 2)];
          const cooldownMinutes = (userControlled || loginRequired) ? Math.max(5, baseMinutes) : baseMinutes;
          const retryAfter = canAutoCooldown ? now() + cooldownMinutes * 60_000 : undefined;
          const { recovery: _prevRecovery, retryAfter: _prevRetryAfter, balanceWait: _prevBalanceWait, ...baseItem } = item;
          return {
            ...baseItem,
            identity,
            halted: true,
            ...(insufficientBalance ? { balanceWait: { accountId: customerAccount.accountId, required: requiredBalance ?? null } } : {}),
            ...(recovery ? { recovery } : {}),
            ...(autoCooldowns ? { autoCooldowns } : {}),
            ...(retryAfter != null ? { retryAfter } : {}),
          };
        }));
      }
      await showResultAsync(identity, pausedResult(checkpoint?.next ?? timings.at(-1)?.stage ?? result.next, summary), final);
    }
    const review = (needsReview && !insufficientBalance) ? reportOrderException(request, final.row, {
      stage: checkpoint?.next ?? timings.at(-1)?.stage ?? result.next, status: final.status || '办理中',
      completed: Object.keys(checkpoint?.receipts ?? {}),
      pending: checkpoint?.pending?.stage ?? Boolean(checkpoint?.pending), error: summary.slice(0, 300),
      verifiedSheet: { checked: Boolean(final.checked), status: final.status ?? '', result: final.result ?? '',
        aiGenerated: final.aiGenerated ?? '', publicationMode: final.publicationMode ?? '', taskId: final.taskId ?? null },
      ...(canAutoCooldown ? { automaticRetry: true, ...(recordedAutoCooldowns ? { autoCooldowns: recordedAutoCooldowns } : {}) } : {}),
      ...(recovery ? { recovery } : {}),
    }) : undefined;
    return { row: final.row, status: summary.replace(/\s+/g, ' ').slice(0, 240),
      ...(timings.length ? { timings } : {}),
      ...(review ? { review } : {}) };
  }

  async function processBatch(id, finish) {
    const eventIds = new Set(Array.isArray(id) ? id : [id]);
    const runnable = item => !item.pid && !item.blocked && !(item.notBefore > now());
    let request = requests().find(item => eventIds.has(item.event.id) && runnable(item));
    const hasRepublishRequest = () => republishJobs().some(job => eventIds.has(job.event.id) && runnableRepublish(job));
    if (!request && !hasRepublishRequest()) return { status: '该请求已处理或已取消' };
    let release;
    const retryDelay = 150;
    const maxRetries = 200;
    for (let attempt = 0; ; attempt++) {
      release = claimWorker(workerPath, 'batch');
      if (release) break;
      const holder = readState(workerPath, null);
      // The lock may disappear between the failed claim and this read.
      const canRetry = !holder || holder.role === 'watch' || holder.role === 'resume';
      if (!canRetry || attempt >= maxRetries) return { status: '星图后台正在办理' };
      await wait(retryDelay);
    }
    if (hasRepublishRequest()) {
      try { return await processRepublishes(finish); } finally { release(); }
    }
    request = requests().find(item => eventIds.has(item.event.id) && runnable(item));
    if (!request) {
      release();
      return { status: '该请求已处理或已取消' };
    }
    const jobs = [];
    const active = new Map();
    const displays = new Map();
    let progressFlush;
    function flushProgress(snapshot) {
      if (progressFlush || !displays.size) return progressFlush;
      const pending = [...displays.values()];
      displays.clear();
      progressFlush = (async () => {
        const rows = snapshot ?? await readRowsAsync();
        const changes = [];
        for (const { identity, result } of pending) {
          let row;
          try { row = findSameRegistration(rows, identity); } catch { continue; }
          const stalePrePublishDisplay = row.status === '待发布' &&
            [R.source, R.customer, R.enroll, R.order, R.upload].includes(result);
          if (row.checked && !finalPublication(row.status) && !stalePrePublishDisplay && row.result !== result) {
            changes.push({ row, result });
          }
        }
        if (write === writeSheetTrigger) await writeProgressBatchAsync(changes);
        else for (const { row, result } of changes) await writeAsync(row.row, result, row.sheetId);
      })().catch(error => {
        console.warn('过程进度未同步，将以最终回执为准：', error.message);
      }).finally(() => { progressFlush = undefined; });
      return progressFlush;
    }
    const progressTimer = setInterval(() => { void flushProgress(); }, 3000);
    progressTimer.unref();
    // Leave time for admitted orders to finish before the supervisor deadline.
    const admitUntil = now() + 12 * 60_000;
    function launch(job, row, claimed, batchRows) {
      const startedAt = Date.now();
      const running = processRequest(job.event.id, displays, claimed, batchRows, () => progressFlush)
        .then(result => ({ ...result, startedAt, finishedAt: Date.now() })).catch(error => {
        console.error(error);
        return { row: job.row, status: `暂停，请核对：${error.message}`,
          review: reportOrderException(job, job.row, { error: error.message.slice(0, 300) }) };
      }).finally(() => { displays.delete(job.event.id); active.delete(job.event.id); });
      active.set(job.event.id, { row, running });
      jobs.push(running);
    }
    function categoryLoad(reserved = []) {
      const counts = new Map();
      for (const { row: busy } of [...active.values(), ...reserved]) {
        counts.set(busy.category, (counts.get(busy.category) ?? 0) + 1);
      }
      return counts;
    }
    function compatible(row, reserved = []) {
      if (!row?.checked) return false;
      const busyList = [...active.values(), ...reserved];
      if (busyList.length >= maxConcurrency) return false;
      const categoryLimit = categoryConcurrency(row.category);
      if (Number.isSafeInteger(categoryLimit) && categoryLimit > 0 &&
          busyList.filter(({ row: busy }) => busy.category === row.category).length >= categoryLimit) return false;
      for (const { row: busy } of busyList) {
        if (row.orderId && row.orderId === busy.orderId) return false;
        if (row.category !== busy.category) continue;
        if (String(row.videoId) === String(busy.videoId)) return false;
      }
      return true;
    }
    async function reserveFairly(pool, reserved, reserveFn) {
      const remaining = [...pool];
      while (remaining.length && active.size + reserved.length < maxConcurrency) {
        const loads = categoryLoad(reserved);
        let bestIndex = 0;
        let bestLoad = loads.get(remaining[0].live.category) ?? 0;
        for (let i = 1; i < remaining.length; i++) {
          const load = loads.get(remaining[i].live.category) ?? 0;
          if (load < bestLoad) {
            bestLoad = load;
            bestIndex = i;
          }
        }
        const [{ job }] = remaining.splice(bestIndex, 1);
        await reserveFn(job);
      }
    }
    let firstWave = true;
    try {
      while ((firstWave || active.size || resumeFiles().length) && now() < admitUntil && !inQuietWindow()) {
        if (!firstWave && active.size >= maxConcurrency && !resumeFiles().length) {
          await flushProgress();
          await Promise.race(Array.from(active.values(), item => item.running));
          continue;
        }
        try {
          const rows = await readRowsAsync();
          acceptRepublish(rows);
          await flushProgress(rows);
          const protection = new Map();
          for (const file of resumeFiles()) {
            const { targets, options } = readState(file);
            for (const sheetId of new Set(targets.map(target => target.sheetId))) await batchAuthorized(protection, sheetId);
            const available = targets.filter(target => protection.get(target.sheetId));
            const deferred = targets.filter(target => !protection.get(target.sheetId));
            if (available.length) restoreRequests(rows, available, { ...options, protection });
            if (!deferred.length) unlinkSync(file);
            else if (available.length) saveState(file, { targets: deferred, options });
          }
          await recoverBalanceWaiter(rows);
          const reserved = [];
          async function reserve(job) {
            const row = await liveRequestAsync(rows, job);
            if (!compatible(row, reserved)) return;
            if (!await batchAuthorized(protection, row.sheetId)) return;
            reserved.push({ job, row,
              result: finalPublication(row.status) ? finishedResult(row.status) : R.queued });
          }
          if (firstWave) await reserve(request);
          const candidates = [];
          for (const job of requests()) {
            if (!runnable(job) || job.event.id === request.event.id) continue;
            const live = await liveRequestAsync(rows, job);
            if (compatible(live)) candidates.push({ job, live });
          }
          await reserveFairly(candidates.filter(({ job, live }) => !enrollmentRecheck(job, live)), reserved, reserve);
          const match = row => compatible(row, reserved) && (!candidates.length || !finalPublication(row.status));
          for (let event = await enqueueAsync(rows, match, false, protection, categoryLoad(reserved));
               event;
               event = await enqueueAsync(rows, match, false, protection, categoryLoad(reserved))) {
            await reserve(requests().find(job => job.event.id === event.id));
          }
          await reserveFairly(candidates.filter(({ job }) => !reserved.some(item => item.job.event.id === job.event.id)), reserved, reserve);
          firstWave = false;
          if (reserved.length) {
            const changes = reserved.filter(({ row, result }) => row.result !== result);
            if (write === writeSheetTrigger) await writeProgressBatchAsync(changes);
            else for (const { row, result } of changes) await writeAsync(row.row, result, row.sheetId);
            const verified = await readRowsAsync();
            let launched = 0;
            for (const { job, row, result } of reserved) {
              const claimed = await liveRequestAsync(verified, job);
              if (claimed?.checked && claimed.result === result && compatible(claimed)) {
                launch(job, row, claimed, verified);
                launched++;
              } else if (claimed && !claimed.checked) putRequest(null, job.event.id);
            }
            if (!launched && !active.size) break;
            await new Promise(resolve => setImmediate(resolve));
            continue;
          }
          if (!active.size) break;
        } catch (error) {
          console.error('并行查表失败，将重试：', error.message);
          if (!active.size && !jobs.length) return { status: '并行查表失败，保留队列重试：' + error.message };
          if (!active.size) break;
        }
        if (active.size >= maxConcurrency) {
          await Promise.race(Array.from(active.values(), item => item.running));
        } else {
          const timer = new AbortController();
          try {
            await Promise.race([...Array.from(active.values(), item => item.running),
              delay(pollInterval, undefined, { signal: timer.signal })]);
          } finally {
            timer.abort();
          }
        }
      }
      const [first, ...companions] = await Promise.all(jobs);
      return companions.length ? { ...first, companions } : first ?? { status: '该请求已处理或已取消' };
    } finally {
      try {
        await Promise.allSettled(jobs);
        clearInterval(progressTimer);
        try {
          await finish?.();
        } catch (error) {
          console.error('批次浏览器会话交接未完成：', error.message);
        }
      } finally {
        try {
          // The scheduler may merge several events; re-emit any still waiting for a later wave.
          for (const queued of requests().filter(item => eventIds.has(item.event.id) && runnable(item))) {
            putRequest({ ...queued, event: { ...queued.event, id: randomUUID() } }, queued.event.id);
          }
        } finally {
          release();
        }
      }
    }
  }

  return { watch, processRequest, processBatch, resumeReceived, balanceCheckDue, checkBalanceWaiters };
}

function automationEvents(contextPath, type) {
  const context = JSON.parse(readFileSync(contextPath, 'utf8'));
  const events = context.events.filter(event => event.source === source && event.type === type);
  if (!events.length) throw new Error('后台本轮没有有效的飞书触发请求');
  return events;
}

export async function runFromAutomation(contextPath, trigger) {
  const events = automationEvents(contextPath, eventType);
  if (trigger && !trigger.processBatch) return trigger.processRequest(events[0].id);
  if (trigger) return trigger.processBatch(events.map(event => event.id));
  const session = createOrderBrowserSession();
  const batch = createSheetTrigger({
    run: options => runFromSheet(options, { session }),
    readAvailableBalance: probeCustomerAvailableBalance,
  });
  return batch.processBatch(events.map(event => event.id), () => session.handOff());
}

function reportEvents(summary, events) {
  // The scheduler assigns the source from the rule's emits configuration.
  const receiptEvents = events.map(({ source: _source, ...event }) => event);
  console.log(`${summary}\n\n\`\`\`agent-autoloop\n${JSON.stringify({ events: receiptEvents })}\n\`\`\``);
}

function checkBalanceFromWatcher(trigger) {
  if (existsSync(`${queuePath}.worker`) || !trigger.balanceCheckDue()) return;
  const script = `globalThis.__XINGTU_BRAND__ = ${JSON.stringify(activeBrandId)};\n` +
    `const { createSheetTrigger } = await import(${JSON.stringify(import.meta.url)});\n` +
    `const { probeCustomerAvailableBalance } = await import(${JSON.stringify(new URL('./customer-actions.mjs', import.meta.url).href)});\n` +
    'const rows = await createSheetTrigger({ readAvailableBalance: probeCustomerAvailableBalance }).checkBalanceWaiters();\n' +
    'console.log("XINGTU_BALANCE_RECOVERY=" + JSON.stringify(rows));';
  const call = resolveCommandInvocation(executable('browser'), ['nodejs', '-e', script]);
  const runner = spawnSync(call.file, call.args, {
    encoding: 'utf8', timeout: balanceCheckTimeoutMs, maxBuffer: 1024 * 1024,
    env: { ...process.env, XINGTU_BRAND: activeBrandId },
    ...(call.shell ? { shell: true } : {}),
  });
  if (runner.error || runner.status !== 0) {
    console.warn('星图余额复查未完成：', runner.error?.message ?? runner.stderr?.trim());
  } else if (runner.stderr?.trim()) {
    console.warn(runner.stderr.trim());
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const cliArgs = extractBrandFromArgs(process.argv.slice(2)).argv;
  const subcommand = cliArgs[0];
  const context = process.env.AGENT_AUTOLOOP_CONTEXT;
  if (subcommand === 'resume-reviewed') {
    const targets = automationEvents(context, recoveryType).flatMap(event => {
      let detail;
      try { detail = JSON.parse(event.detail); } catch { return []; }
      const { sheetId, row, videoId, reviewId } = detail ?? {};
      if (!isTriggerSheet(sheetId) || !Number.isSafeInteger(row) || row < 2 ||
          typeof videoId !== 'string' || !/^\d+$/.test(videoId) ||
          typeof reviewId !== 'string' || !reviewId) return [];
      return [{ sheetId, row, videoId, reviewId }];
    });
    if (targets.length) {
      const result = createSheetTrigger().resumeReceived(targets);
      console.log(JSON.stringify(result));
      if (result.resumed?.length || result.accepted?.length) await wakeWorkbook('Codex 核对后按星图原单续跑').catch(error =>
        console.error('唤醒查表失败，下一轮定时检查将继续：', error.message));
    }
  } else if (subcommand === 'resume-received') {
    const rawArgs = cliArgs.slice(1);
    const rebind = rawArgs.includes('--rebind');
    const targets = rawArgs.filter(value => value !== '--rebind').map(value => {
      const [sheetId, row, videoId, extra] = value.split(':');
      if (extra !== undefined || !sheetId || !/^\d+$/.test(row ?? '') || Number(row) < 2 || !/^\d+$/.test(videoId ?? '')) {
        throw new Error('续办目标须是 子表ID:行号:成片ID');
      }
      return { sheetId, row: Number(row), videoId };
    });
    if (!targets.length) throw new Error('请指定要按原回执续办的登记行');
    const result = createSheetTrigger().resumeReceived(targets, {
      retryCapacity: true, retryPreheat: true, retryUpload: true, ...(rebind ? { rebind: true } : {}),
    });
    console.log(JSON.stringify(result));
    if (result.resumed?.length || result.accepted?.length) await wakeWorkbook('按已领取的原勾选恢复星图订单').catch(error =>
      console.error('唤醒查表失败，下一轮定时检查将继续：', error.message));
  } else if (subcommand === 'run') {
    const events = automationEvents(context, eventType);
    const marker = 'XINGTU_SHEET_RESULT=';
    const script = `globalThis.__XINGTU_BRAND__ = ${JSON.stringify(activeBrandId)};\n` +
      `const { runFromAutomation } = await import(${JSON.stringify(import.meta.url)});\n` +
      `console.log(${JSON.stringify(marker)} + JSON.stringify(await runFromAutomation(${JSON.stringify(context)})));`;
    const browserCall = resolveCommandInvocation(executable('browser'), ['nodejs', '-e', script]);
    const runner = spawnSync(browserCall.file, browserCall.args, {
      encoding: 'utf8', maxBuffer: 1024 * 1024, env: { ...process.env, XINGTU_BRAND: activeBrandId },
      ...(browserCall.shell ? { shell: true } : {}),
    });
    const output = `${runner.stdout ?? ''}\n${runner.stderr ?? ''}`;
    const line = output.split('\n').find(text => text.startsWith(marker));
    if (runner.error || runner.status !== 0 || !line) {
      const errors = events.flatMap(event => {
        const row = Number(/^row-(\d+)$/.exec(event.subject)?.[1]);
        return Number.isSafeInteger(row) && row >= 2 ? [exceptionEvent(event.id, row)] : [];
      });
      if (!errors.length) throw new Error('异常轮次缺少有效登记行');
      console.error(runner.error ?? (output.trim() || '后台浏览器未返回办理结果'));
      reportEvents('飞书星图后台异常退出', errors);
    } else {
      const result = JSON.parse(line.slice(marker.length));
      const results = [result, ...(result.companions ?? [])];
      const report = results.map(item => {
        const summary = item.row ? `飞书登记表第 ${item.row} 行 ${item.lane ? item.lane + '｜' : ''}${item.status}` : item.status;
        const timing = item.timings?.map(({ stage, ms }) => `${stage}=${(ms / 1000).toFixed(2)}s`).join(' ') ?? '';
        return timing ? summary + '\n耗时 ' + timing : summary;
      }).join('\n');
      const measured = results.filter(item => item.finishedAt >= item.startedAt);
      const batch = measured.length > 1 ? '\n订单办理时段 ' + measured.map(item =>
        `第${item.row}行 ${item.startedAt}–${item.finishedAt}`).join('，') : '';
      const reviews = results.flatMap(item =>
        item.review && shouldEscalateReviewToCodex(item.review) ? [item.review] : []);
      if (reviews.length) reportEvents(report + batch, reviews);
      else console.log(report + batch);
      await wakeWorkbook('星图本轮办理结束，检查其他已勾选行').catch(error =>
        console.error('唤醒查表失败，下一轮定时检查将继续：', error.message));
    }
  } else if (isXingtuQuietHours()) {
    console.log('夜间休眠时段（00:00–10:00）：暂停轮询与发单，10:00 自动恢复');
  } else {
    const trigger = createSheetTrigger();
    checkBalanceFromWatcher(trigger);
    const events = trigger.watch();
    if (events.length) reportEvents('星图登记表有一条待处理勾选', events);
    else console.log('没事可做：没有可领取的星图登记表请求');
  }
}
