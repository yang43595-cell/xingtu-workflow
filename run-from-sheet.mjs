import { claimOrderLock } from './order-lock.mjs';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { accountFor, pricingFor } from './category.mjs';
import { attachSpace, check, closeCompletedOrderPages, createBrowserSession, creatorDetailPath, creatorOrderSpaceFor, customerDetailPath, customerOrderSpaceFor, customerSpace, hasPath, openOrderSpace, orderPages, sourceSpace, xingtuOrigin } from './browser.mjs';
import { createWorkflow, isLocallyCreatedTask, readOrderPageState, stages, stagesFor } from './workflow.mjs';
import { isInsufficientCustomerBalanceError, prepareCustomerTask, publishCustomerTask, orderFromCustomer } from './customer-actions.mjs';
import { verifyBrowserSource } from './source-browser.mjs';
import { ensureApiSourceFile, fetchApiSource, removeApiSource, verifyApiSource } from './source-api.mjs';
import { inspectCreatorOrder, prepareCreatorVideo, publishCreatorVideo } from './creator-post.mjs';
import { prepareCreatorAssignment } from './.agents/skills/xingtu-assign-creator/scripts/assign.mjs';
import { applyAsCreator } from './.agents/skills/xingtu-apply-as-creator/scripts/apply.mjs';
import { isPublicationReviewStatus, isRejectedPublicationStatus, isTransientFeishuError, sameSheet } from './registration.mjs';

const milestones = [...stages, '待发布', '已投稿'];
const commitStages = ['task-published', 'assigned', 'enrolled', 'ordered', 'video-ready', 'posted'];

export function createOrderBrowserSession(attach = attachSpace, reclaim = attach === attachSpace &&
  typeof listTaskSpaces === 'function' ? { list: listTaskSpaces, attach: attachSpace } : null,
readState = readOrderPageState, sessionOptions) {
  const shared = createBrowserSession(attach, async (task, name) => {
    try {
      await closeCompletedOrderPages(task, name, name === sourceSpace ? { completed: [], active: [] } : readState());
    } catch (error) {
      console.error('旧订单页面清理未完成：', error.message);
    }
  }, sessionOptions);
  return {
    ...shared,
    ...(attach === attachSpace ? { openOrder: openOrderSpace } : {}),
    async handOff() {
      await shared.handOff();
      if (!reclaim) return;
      const spaces = (await reclaim.list()).filter(entry => /^(?:星图投稿|星图达人|星图客户|星图巡检)-/.test(entry.name ?? '') &&
        ['agent', 'agentDelegatedToUser'].includes(entry.ownership));
      if (!spaces.length) return;
      const { completed, active, published } = readState();
      const activeTasks = new Set(active.map(order => order.taskId).filter(Boolean));
      const activeSpaces = new Set(active.flatMap(order =>
        [order.customerSpace, order.creatorSpace, order.ephemeralCreatorSpace]).filter(Boolean));
      for (const entry of spaces) {
        if (activeSpaces.has(entry.name)) continue;
        const finished = entry.name.startsWith('星图巡检-') ||
          (entry.name.startsWith('星图客户-')
            ? completed.some(done => done.customerSpace === entry.name) ||
              published.some(order => order.space === entry.name && !activeTasks.has(order.taskId) &&
                completed.some(done => done.taskId === order.taskId))
            : completed.some(order => order.creatorSpace === entry.name || order.ephemeralCreatorSpace === entry.name));
        if (!finished) continue;
        try {
          const task = await reclaim.attach(entry.name);
          await task.finish({ keep: [] });
        } catch (error) {
          console.error('已完成订单空间回收未完成：', error.message);
        }
      }
    },
  };
}

function businessIds(record) {
  return { row: record.row, title: record.taskTitle, videoId: record.identity?.videoId,
    taskId: record.taskId, orderId: record.receipts?.['video-ready']?.orderId };
}

function appointment(record, commit, beforeCommit, freshTask = false) {
  return { taskId: record.taskId, expectedTitle: record.taskTitle, category: record.identity.category, creator: accountFor(record.identity).creator,
    submit: commit && !record.pending, verifyOnly: Boolean(record.pending), freshTask, beforeCommit };
}

const operations = {
  inspect: async ({ space, record }) => inspectCreatorOrder(await space(accountFor(record.identity).space), record),
  'source-verified': async ({ space, record, options, browser, precheckOnly }) => ({
    receipt: options.sourceMode === 'browser' || options.sDrivePath
      ? await browser.withTask(sourceSpace, async () => verifyBrowserSource(await space(sourceSpace), record, options))
      : precheckOnly ? await verifyApiSource(record) : await fetchApiSource(record),
  }),
  'form-ready': async ({ space, record, options, useOrderSpaces }) => ({ receipt: await prepareCustomerTask(await space(customerSpace), record,
    { discardFailedForm: options.through === '已投稿', reuseLookup: Boolean(useOrderSpaces) }) }),
  'task-published': async ({ space, record, commit, beforeCommit, clearPendingRetry, freshForm }) => {
    const result = await publishCustomerTask(await space(customerSpace), record, {
      commit, beforeCommit, clearPendingRetry, freshForm,
    });
    return result.status === '已发布' ? { receipt: result } : { stop: result };
  },
  assigned: async ({ space, record, commit, beforeCommit, clearPendingRetry, freshTask }) => {
    const customerPages = await space(customerSpace);
    let result = await prepareCreatorAssignment(appointment(record, commit, beforeCommit, freshTask), customerPages);
    if (record.pending?.stage === 'assigned' && result.outcome === 'unverified' && clearPendingRetry) {
      const cleared = await clearPendingRetry('星图任务已邀约名单已回读确认尚未包含目标达人');
      result = await prepareCreatorAssignment(appointment(cleared, true, beforeCommit, false), customerPages);
    }
    return result.status === '已邀约' ? { receipt: result } : { stop: result };
  },
  enrolled: async ({ space, record, commit, beforeCommit, clearPendingRetry }) => {
    const creatorPages = await space(accountFor(record.identity).space);
    let result = await applyAsCreator(appointment(record, commit, beforeCommit), creatorPages);
    if (record.pending?.stage === 'enrolled' && clearPendingRetry &&
        (result.outcome === 'unverified' || result.outcome === 'prepared' || result.status === '预热中')) {
      const cleared = await clearPendingRetry('达人端任务详情已回读确认尚未完成报名');
      if (result.status === '预热中') return { stop: result };
      result = await applyAsCreator(appointment(cleared, true, beforeCommit), creatorPages);
    }
    if (['applied', 'already-applied'].includes(result.outcome)) {
      if (result.price !== pricingFor(record.identity).price) return { stop: { ...result, status: '报名报价待核对' } };
      return { receipt: { ...result, status: '已报名' } };
    }
    return { stop: result };
  },
  ordered: async ({ space, record, commit, beforeCommit, clearPendingRetry }) => {
    const result = await orderFromCustomer(await space(customerSpace), record, {
      commit, beforeCommit, clearPendingRetry,
      getCreatorSpace: () => space(accountFor(record.identity).space),
    });
    return result.status === '已下单' ? { receipt: result } : { stop: result };
  },
  'video-ready': async ({ space, creatorSpaceName, record, commit, beforeCommit, clearPendingRetry, saveUploadSelection, sheetCopy, caption, options, browser }) => {
    const target = await space(accountFor(record.identity).space);
    const result = await prepareCreatorVideo(target, record,
      { commit, beforeCommit: value => beforeCommit(creatorSpaceName ? { ...value, postingSpace: creatorSpaceName } : value),
        clearPendingRetry, saveUploadSelection, sheetCopy, caption, verifiedDraft: options.verifiedDraft,
        acquireUploadSlot: browser.acquireUploadSlot });
    if (creatorSpaceName) result.postingSpace = creatorSpaceName;
    return result.publishEnabled ? { receipt: result } : { stop: result };
  },
  posted: async ({ space, openCreatorForPost, browser, context, commit, beforeCommit, clearPendingPublish, saveEditor, reprepareVideo, options }) => {
    const target = openCreatorForPost ? await openCreatorForPost(context) : await space(accountFor(context).space);
    return publishCreatorVideo(target, context, {
      commit, beforeCommit, clearPendingPublish, saveEditor, reprepareVideo, caption: options.caption,
      withPublish: action => browser.withCreatorPublish(accountFor(context).creator, action),
    });
  },
};

async function measure(options, stage, run) {
  options.onStage?.(stage);
  const started = performance.now();
  try {
    return await run();
  } finally {
    options.onTiming?.(stage, Math.round(performance.now() - started));
  }
}

function invokeWorkflow(workflow, command, payload) {
  return workflow.isAsync && typeof workflow.executeAsync === 'function'
    ? workflow.executeAsync(command, payload)
    : workflow.execute(command, payload);
}

async function postFromReady(workflow, row, identity, options, allow, space, actions, openCreatorForPost, browser, reprepareSource) {
  const target = { row, identity };
  let context = await invokeWorkflow(workflow, 'publish-prepare', target);
  if (!context.receipt) {
    if (context.next === 'publish-begin' && allow.has('posted') && options.creatorLimitReached?.(context.account)) {
      return { ...context, status: '今日抖音投稿已达上限', dailyLimitReached: true, next: 'posted' };
    }
    let commit = allow.has('posted') && !context.pending;
    const clearPendingPublish = allow.has('posted') ? async evidenceText => {
      check(context.pending, '当前无待核实的投稿标记');
      context = await invokeWorkflow(workflow, 'publish-retry', {
        ...target, receipt: { status: '未提交', evidence: evidenceText },
      });
      commit = true;
      return context;
    } : undefined;
    const beforeCommit = async receipt => {
      check(commit && context.next === 'publish-begin', '本轮尚未授权发送抖音作品');
      context = await invokeWorkflow(workflow, 'publish-begin', { ...target, receipt });
      return context;
    };
    const saveEditor = async editor => {
      context = await invokeWorkflow(workflow, 'publish-editor', { ...target, receipt: editor });
    };
    const reprepareVideo = allow.has('posted') && reprepareSource && actions['video-ready'] ? async targetSpace => {
      const activeSource = await reprepareSource(context, target);
      const sheetCopy = context.videoTitle?.title;
      const configuredCaption = context.videoTitle?.source === 'specified' ? undefined : options.caption;
      const recordForUpload = {
        row: context.row,
        taskId: context.taskId,
        taskTitle: context.taskTitle,
        identity: { ...(context.identity ?? identity), orderId: context.orderId },
        receipts: { 'source-verified': activeSource },
        pending: null,
        retryChecks: [],
      };
      const creatorSpaceName = context.postingSpace || targetSpace?.spaceName;
      const outcome = await measure(options, 'video-ready', () => actions['video-ready']({
        space,
        creatorSpaceName,
        record: recordForUpload,
        commit: true,
        beforeCommit: async () => {},
        clearPendingRetry: undefined,
        saveUploadSelection: async () => {},
        sheetCopy,
        caption: configuredCaption,
        options,
        browser,
      }));
      if (!outcome?.receipt) return outcome?.stop ?? { status: '待核实', stage: 'posted', taskId: context.taskId, orderId: context.orderId, videoId: context.videoId };
      context = await invokeWorkflow(workflow, 'publish-editor', { ...target, receipt: outcome.receipt });
      return outcome.receipt;
    } : undefined;
    const result = await measure(options, 'posted', () =>
      actions.posted({ space, openCreatorForPost, browser, context, commit, beforeCommit, clearPendingPublish, saveEditor, reprepareVideo, options }));
    if (!result.platformStatus) return { ...context, ...result, next: 'posted' };
    context = await invokeWorkflow(workflow, 'publish-record', { ...target, receipt: result });
  }
  if (context.next === 'publish-writeback') {
    context = await measure(options, 'publish-writeback', () => invokeWorkflow(workflow, 'publish-writeback', target));
  }
  const rejected = isRejectedPublicationStatus(context.tableStatus);
  return { ...context, status: rejected ? context.tableStatus : '已投稿',
    platformStatus: rejected ? '平台审核拒绝' : context.receipt.platformStatus };
}

const isUserControlError = error =>
  /Control of this task space is with the user|The task is under user control|正由用户控制/i.test(error?.message ?? '');

async function isBlankShellTask(task) {
  if (task?.ownership === 'user' || typeof task?.finish !== 'function' || typeof task?.tabs !== 'function') return false;
  try {
    const tabs = await task.tabs();
    return Array.isArray(tabs) && tabs.length > 0 &&
      tabs.every(tab => ['about:blank', 'chrome://newtab/'].includes(tab?.url));
  } catch {
    return false;
  }
}

async function settleOrderTask(task, destroy, skipForUserControl = false) {
  if (!task || skipForUserControl || task.ownership === 'user') return;
  const shouldDestroy = destroy || await isBlankShellTask(task);
  if (shouldDestroy && typeof task.finish === 'function') await task.finish({ keep: [] });
  else if (typeof task.handOff === 'function') await task.handOff();
}

export async function runFromSheet(options = {}, { workflow = createWorkflow({ sheetId: options.sheetId }), actions = operations,
  attach = attachSpace, session, openOrder, openPosting, ensureSourceFile = ensureApiSourceFile, removeSource = removeApiSource } = {}) {
  const { row, identity, through = '待发布', allow: requested = [] } = options;
  check(milestones.includes(through), '请指定可识别的工作流终点');
  check(Array.isArray(requested) && requested.every(stage => commitStages.includes(stage)), '请指定本轮实际授权提交的步骤');
  const allow = new Set(requested);
  const browser = session ?? (attach === attachSpace ? createOrderBrowserSession(attach) : createBrowserSession(attach));
  const useOrderSpaces = Boolean(openOrder || openPosting || session?.openOrder || (!session && attach === attachSpace));
  const openEphemeral = openOrder ?? openPosting ?? session?.openOrder ?? openOrderSpace;
  const spaces = new Map();
  let customerName = customerSpace;
  let creatorAnchor;
  let creatorName;
  let customerTask;
  let customerOpening;
  let creatorTask;
  let creatorOpening;
  let customerWorkDone = false;

  function ensureCustomerPages() {
    if (!customerOpening) {
      customerOpening = Promise.resolve().then(() => openEphemeral(customerName, customerSpace, { create: true })).then(task => {
        customerTask = task;
        return orderPages(task, options.onPageAction);
      }).catch(error => {
        customerOpening = undefined;
        spaces.delete(customerSpace);
        throw error;
      });
      spaces.set(customerSpace, customerOpening);
    }
    return customerOpening;
  }

  function ensureCreatorPages(name = creatorName, parent = creatorAnchor, create = true) {
    if (!creatorOpening) {
      creatorName = name;
      creatorAnchor = parent;
      creatorOpening = Promise.resolve().then(() => openEphemeral(name, parent, { create })).then(task => {
        creatorTask = task;
        return orderPages(task, options.onPageAction);
      }).catch(error => {
        creatorOpening = undefined;
        spaces.delete(parent);
        throw error;
      });
      spaces.set(parent, creatorOpening);
    }
    return creatorOpening;
  }

  async function space(name) {
    if (useOrderSpaces && name === customerSpace) return ensureCustomerPages();
    if (useOrderSpaces && creatorAnchor && name === creatorAnchor) return ensureCreatorPages();
    if (!spaces.has(name)) spaces.set(name, browser.space(name).then(task => orderPages(task, options.onPageAction)));
    return spaces.get(name);
  }

  async function openCreatorForPost(context) {
    const parent = accountFor(context).space;
    if (!useOrderSpaces) return space(parent);
    const orderSpaceName = context.postingSpace || creatorName || creatorOrderSpaceFor(context);
    if (orderSpaceName) {
      return ensureCreatorPages(orderSpaceName, parent);
    }
    if (!spaces.has(parent)) spaces.set(parent, browser.space(parent).then(task => orderPages(task, options.onPageAction)));
    return spaces.get(parent);
  }

  async function closePages(name, keep = [], matches) {
    if (!spaces.has(name)) return;
    try {
      const closed = await (await spaces.get(name)).closeOwned(keep, matches);
      if (closed > 0) options.onPagesReleased?.(name === customerSpace ? customerName : name, closed);
    } catch (error) {
      console.error('本单页面清理未完成：', error.message);
    }
  }

  const wholeOrder = through === '待发布' || through === '已投稿';
  let failure;
  let releaseOrder;
  let posted = false;
  let currentRecord;
  let activeCommitBegan = false;
  let sourceReceipt;
  let backgroundDownload;
  let downloadAbort;
  let downloadSettled = false;
  let unpersistedDownload;
  let releaseForPreheat = false;
  let releaseForDailyLimit = false;
  let releaseCustomer;
  const clearPostedSource = () => {
    try {
      removeSource(sourceReceipt);
    } catch (error) {
      console.warn('本单 API 原片清理未完成：', error.message);
    }
  };
  const startBackgroundDownload = activeRecord => {
    if (backgroundDownload || !wholeOrder || !sourceReceipt?.apiMedia || sourceReceipt?.apiFile) return;
    downloadAbort = new AbortController();
    downloadSettled = false;
    backgroundDownload = Promise.resolve().then(() => measure(options, 'source-download', () =>
      ensureSourceFile(sourceReceipt, activeRecord, { signal: downloadAbort.signal }))).then(upgraded => {
      downloadSettled = true;
      unpersistedDownload = upgraded;
      return upgraded;
    }, error => {
      downloadSettled = true;
      throw error;
    });
    // Prevent unhandled rejection if an earlier stage throws before video-ready awaits it.
    backgroundDownload.catch(() => {});
  };
  const reprepareSource = async (pubContext, target) => {
    let currentSource = pubContext.sourceReceipt ?? sourceReceipt;
    check(currentSource, '缺少同单已核实的原片回执，无法重开抖音上传');
    const needsApiDownload = Boolean(
      (currentSource.apiMedia && !currentSource.apiFile) ||
      (currentSource.apiFile?.path && !existsSync(currentSource.apiFile.path))
    );
    if (needsApiDownload) {
      const downloaded = await measure(options, 'source-download', () =>
        ensureSourceFile({ ...currentSource, apiFile: undefined }, { identity: pubContext.identity ?? targetIdentity }, {}));
      const updated = await invokeWorkflow(workflow, 'publish-source', { ...target, receipt: downloaded });
      currentSource = updated.sourceReceipt ?? downloaded;
    }
    sourceReceipt = currentSource;
    return currentSource;
  };
  const publish = async (recordRow, recordIdentity) => {
    options.onStage?.('posted');
    let result;
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        result = await postFromReady(workflow, recordRow, recordIdentity, options, allow, space, actions, openCreatorForPost, browser, reprepareSource);
      } catch (error) {
        if (attempt || !options.canRetryPublication ||
            /control of this task space is with the user|正由用户控制/i.test(error.message) ||
            !(isTransientFeishuError(error) || /timed out|超时|EGO_PAGE_(?:UNRESPONSIVE|EVALUATION_TIMED_OUT)/i.test(error.message)) ||
            !await options.canRetryPublication()) throw error;
        // The next pass re-reads the checkpoint. A pending submission permits only verification.
        continue;
      }
      if (attempt || result.status !== '待核实' || !result.pending || !await options.canRetryPublication?.()) break;
    }
    posted = result.status === '已投稿' || isRejectedPublicationStatus(result.status);
    releaseForDailyLimit = Boolean(result.dailyLimitReached);
    return result;
  };
  try {
    let targetIdentity = identity;
    if (workflow.directory) {
      if (!targetIdentity) {
        const planned = await invokeWorkflow(workflow, 'status', { row });
        targetIdentity = planned.identity;
        if (!targetIdentity) return planned;
      }
      releaseOrder = claimOrderLock(workflow.directory, targetIdentity.sheetId, String(targetIdentity.videoId));
      if (!releaseOrder) return { status: '同一原单正在办理', busyOrder: true };
    }
    let record = await measure(options, 'start', () => invokeWorkflow(workflow, 'start', { row, identity: targetIdentity }));
    currentRecord = record;
    const baseRecord = record.completed ?? record;
    const activeIdentity = record.identity ?? record.completed?.identity ?? identity;
    if (useOrderSpaces) {
      customerName = customerOrderSpaceFor(baseRecord);
      if (activeIdentity) {
        creatorAnchor = accountFor(activeIdentity).space;
        creatorName = creatorOrderSpaceFor(baseRecord);
      }
    }
    const savedReceipts = record.receipts ?? record.completed?.receipts;
    sourceReceipt = savedReceipts?.['source-verified'];
    if (record.status === 'already-marked' && through === '已投稿') {
      if (isRejectedPublicationStatus(record.tableStatus)) return { ...record, status: record.tableStatus, platformStatus: '平台审核拒绝' };
      if (isPublicationReviewStatus(record.tableStatus)) return { ...record, status: '已有投稿记录', platformStatus: record.tableStatus };
      if (!record.completed) return record.tableStatus === '已投稿' ? { ...record, status: '已有投稿记录' } : record;
      return await publish(record.row, record.completed?.identity ?? identity);
    }
    if (record.status) return record;
    const route = stagesFor(record);
    const end = [...route, '待发布', '已投稿'].indexOf(through);
    if (end < 0) return { ...businessIds(record), status: '当前发布形式跳过此步骤', next: record.next };
    const lookupTask = (record.taskId ?? record.identity.taskId)?.trim();
    const freshSharedTask = Boolean(
      lookupTask && !record.identity?.orderId && !record.tableStatus && !record.pending &&
      !record.receipts?.assigned && !record.receipts?.enrolled && !record.receipts?.ordered &&
      isLocallyCreatedTask(lookupTask, workflow.directory)
    );
    if (wholeOrder && actions.inspect && lookupTask && !freshSharedTask && !record.verifiedOrder && !record.receipts?.ordered &&
        record.pending?.stage !== 'video-ready') {
      const observed = await measure(options, 'inspect', () => actions.inspect({ space, record }));
      await closePages(accountFor(record.identity).space, [], tab =>
        hasPath(tab.url, xingtuOrigin, creatorDetailPath + lookupTask));
      if (observed?.ambiguousPost) return { ...businessIds(record), status: '平台已有作品，待核对是否对应本单' };
      if (observed?.post && through !== '已投稿') return { ...businessIds(record), status: '平台已有同单投稿' };
      if (observed) {
        record = await invokeWorkflow(workflow, 'reconcile-order', { row: record.row, identity: record.identity, receipt: observed });
        currentRecord = record;
        if (observed.post) return await publish(record.row, record.identity);
      } else if (record.identity.orderId || record.tableStatus === '待发布') {
        return { ...businessIds(record), status: '已有订单，待核对达人端回执' };
      }
    }
    if (wholeOrder && actions.inspect && through === '已投稿' && allow.has('posted') && !['是', '否'].includes(record.aiGenerated)) {
      return { ...businessIds(record), status: '待填写是否含AI生成' };
    }
    const usePrecheckPipeline = Boolean(wholeOrder && !options.sourceMode && !options.sDrivePath);
    if (wholeOrder && actions.inspect && !record.receipts?.['source-verified']) {
      const source = await measure(options, 'source-verified', () =>
        actions['source-verified']({ space, record, options, browser, precheckOnly: usePrecheckPipeline }));
      if (!source.receipt) return { ...businessIds(record), ...source.stop, next: 'source-verified' };
      try {
        record = await invokeWorkflow(workflow, 'record', { row: record.row, identity: record.identity, stage: 'source-verified', receipt: source.receipt });
        currentRecord = record;
      } catch (error) {
        try { removeSource(source.receipt); } catch {}
        throw error;
      }
      sourceReceipt = record.receipts?.['source-verified'] ?? source.receipt;
      if (identity && identity.videoId === record.identity.videoId && sameSheet(identity, record.identity)) identity.name = record.identity.name;
      await closePages(sourceSpace);
    }
    if (record.verifiedOrder || record.receipts?.enrolled || record.receipts?.ordered) {
      startBackgroundDownload(record);
    }
    let freshForm = false;
    let freshTask = false;
    while (record.next !== 'writeback' && route.indexOf(record.next) <= end) {
      const stage = record.next;
      const missingLocalApiVideo = Boolean(sourceReceipt?.apiFile?.path && !existsSync(sourceReceipt.apiFile.path));
      if (stage === 'video-ready' && (sourceReceipt?.apiMedia && !sourceReceipt?.apiFile || missingLocalApiVideo)) {
        if (missingLocalApiVideo) {
          downloadAbort = new AbortController();
          downloadSettled = false;
          backgroundDownload = Promise.resolve().then(() => measure(options, 'source-download', () =>
            ensureSourceFile({ ...sourceReceipt, apiFile: undefined }, record, { signal: downloadAbort.signal }))).then(upgraded => {
            downloadSettled = true;
            unpersistedDownload = upgraded;
            return upgraded;
          }, error => {
            downloadSettled = true;
            throw error;
          });
        } else {
          startBackgroundDownload(record);
        }
        const downloaded = await backgroundDownload;
        record = await invokeWorkflow(workflow, 'refresh-source', {
          row: record.row, identity: record.identity, receipt: downloaded,
        });
        currentRecord = record;
        unpersistedDownload = undefined;
        sourceReceipt = record.receipts['source-verified'];
      }
      if (!releaseCustomer && ['form-ready', 'task-published', 'assigned', 'ordered'].includes(stage)) {
        releaseCustomer = await browser.acquireCustomerSlot();
      }
      const target = { row: record.row, identity: record.identity };
      let beganCommit = false;
      activeCommitBegan = false;
      let commit = allow.has(stage) && !record.pending;
      const clearPendingRetry = allow.has(stage) ? async evidenceText => {
        check(record.pending?.stage === stage, '仅可清理当前步骤待核实标记');
        record = await invokeWorkflow(workflow, 'retry', {
          ...target, stage, receipt: { status: '未提交', evidence: evidenceText },
        });
        currentRecord = record;
        commit = true;
        return record;
      } : undefined;
      const beforeCommit = async receipt => {
        check(commit, `本轮尚未授权提交「${stage}」`);
        beganCommit = true;
        activeCommitBegan = true;
        record = await invokeWorkflow(workflow, 'begin', { ...target, stage, receipt });
        currentRecord = record;
        return record;
      };
      const saveUploadSelection = receipt => invokeWorkflow(workflow, 'upload-selected', { ...target, stage, receipt });
      const customerStep = wholeOrder && ['assigned', 'ordered'].includes(stage);
      const runStage = async () => {
        const choice = stage === 'video-ready' ? await invokeWorkflow(workflow, 'video-title', target) : undefined;
        const caption = choice?.source === 'specified' ? undefined : options.caption;
        const withWrite = action => {
          const queuedAt = performance.now();
          return browser.withTask(record.taskId, () => {
            options.onTiming?.(stage + '-write-wait', Math.round(performance.now() - queuedAt));
            return action();
          });
        };
        const executeStage = () => actions[stage]({
          space, creatorSpaceName: useOrderSpaces ? creatorName : undefined, useOrderSpaces,
          record, commit, beforeCommit, clearPendingRetry, saveUploadSelection,
          sheetCopy: choice?.title, caption, options, browser, freshForm, freshTask,
        });
        const outcome = ['assigned', 'ordered'].includes(stage) ? await withWrite(executeStage) : await executeStage();
        if (outcome.receipt) {
          if (stage === 'form-ready') outcome.receipt = { ...outcome.receipt, customerSpace: customerName };
          try {
            record = await invokeWorkflow(workflow, 'record', { ...target, stage, receipt: outcome.receipt });
            currentRecord = record;
            activeCommitBegan = false;
          } catch (error) {
            if (stage === 'task-published' || stage === 'form-ready' && options.through === '已投稿') {
              await closePages(customerSpace, outcome.receipt.restoredDraft ? [outcome.receipt.page] : []);
            }
            if (stage === 'source-verified') {
              try { removeSource(outcome.receipt); } catch {}
            }
            throw error;
          }
          if (stage === 'source-verified') {
            sourceReceipt = record.receipts?.['source-verified'] ?? outcome.receipt;
            if (identity && identity.videoId === record.identity.videoId && sameSheet(identity, record.identity)) identity.name = record.identity.name;
          }
          if (stage === 'enrolled') startBackgroundDownload(record);
          if (stage === 'ordered') customerWorkDone = true;
          if (customerStep && !(stage === 'ordered' && useOrderSpaces && typeof customerTask?.finish === 'function')) {
            await closePages(customerSpace);
          }
        }
        return outcome;
      };
      let result;
      try {
        for (let attempt = 0; ; attempt++) {
          try {
            result = await measure(options, stage, runStage);
            break;
          } catch (error) {
            const formStep = stage === 'form-ready' || stage === 'task-published';
            if (attempt || !formStep || beganCommit || error.code !== 'XINGTU_FORM_VALIDATION') throw error;
            console.warn(`飞书第 ${target.row} 行表单回读不符，按原单重试一次：${error.message}`);
          }
        }
      } catch (error) {
        if (customerStep && commit && !beganCommit && record.taskId) {
          await closePages(customerSpace, [], tab => hasPath(tab.url, xingtuOrigin, customerDetailPath + record.taskId));
        }
        throw error;
      }
      if (!result.receipt) {
        releaseForPreheat = stage === 'enrolled' && result.stop?.status === '预热中' && !record.pending;
        return { ...businessIds(record), ...result.stop, next: stage };
      }
      if (stage === 'source-verified') await closePages(sourceSpace);
      if (stage === 'form-ready') {
        freshForm = result.receipt.status === 'prepared' && !result.receipt.restoredDraft;
        await closePages(customerSpace, [result.receipt.page, result.receipt.lookupPage].filter(Boolean));
      }
      if (stage === 'task-published') {
        freshTask = freshForm && commit;
        freshForm = false;
      }
      if (stage === 'assigned') freshTask = false;
      if (stage === 'task-published' || ['assigned', 'ordered'].includes(stage) && !customerStep) await closePages(customerSpace);
      if (releaseCustomer && !['form-ready', 'task-published'].includes(stage)) {
        releaseCustomer();
        releaseCustomer = undefined;
      }
      if (stage === 'ordered' && wholeOrder && useOrderSpaces && customerTask) {
        const finishedCustomer = customerTask;
        customerTask = undefined;
        customerOpening = undefined;
        spaces.delete(customerSpace);
        await settleOrderTask(finishedCustomer, true).catch(error =>
          console.error('本单客户临时空间回收未完成：', error.message));
      }
      if (stage === through) return { ...businessIds(record), status: '已核对', stage, next: record.next, receipt: result.receipt };
    }
    if (end < route.length) return { ...businessIds(record), status: '已到指定步骤', next: record.next };
    const ready = await measure(options, 'writeback', () => invokeWorkflow(workflow, 'writeback', { row: record.row, identity: record.identity }));
    if (through === '已投稿') return await publish(ready.row, ready.identity);
    return { ...businessIds(ready), status: '待发布', next: 'posted' };
  } catch (error) {
    failure = error;
    throw error;
  } finally {
    const userControlled = isUserControlError(failure);
    const releaseForInsufficientBalance = isInsufficientCustomerBalanceError(failure);
    const releaseEphemeral = posted || releaseForPreheat || releaseForDailyLimit;
    const destroyCustomer = Boolean(!userControlled && (customerWorkDone || releaseEphemeral || releaseForInsufficientBalance) && typeof customerTask?.finish === 'function');
    const destroyCreator = Boolean(!userControlled && releaseEphemeral && typeof creatorTask?.finish === 'function');
    try {
      if (backgroundDownload && (failure || releaseForPreheat)) {
        if (!downloadSettled) downloadAbort?.abort();
        await backgroundDownload.catch(() => {});
      }
      if (unpersistedDownload) {
        let persisted = false;
        if (!posted && !releaseForPreheat && currentRecord?.identity && !currentRecord.pending && !activeCommitBegan) {
          try {
            const refreshed = await invokeWorkflow(workflow, 'refresh-source', {
              row: currentRecord.row, identity: currentRecord.identity, receipt: unpersistedDownload,
            });
            currentRecord = refreshed;
            sourceReceipt = refreshed?.receipts?.['source-verified'] ?? unpersistedDownload;
            unpersistedDownload = undefined;
            persisted = true;
          } catch {
            // Fall back to removing the file if the workflow ledger rejects the upgrade.
          }
        }
        if (!persisted && unpersistedDownload) {
          try { removeSource(unpersistedDownload); } catch {}
        }
      }
      if (posted) clearPostedSource();
      if (!userControlled && releaseEphemeral) {
        await Promise.all([...spaces.keys()]
          .filter(name => !(name === customerSpace && destroyCustomer) && !(name === creatorAnchor && destroyCreator))
          .map(name => closePages(name)));
      } else if (!userControlled && releaseForInsufficientBalance) {
        if (!destroyCustomer) await closePages(customerSpace);
      } else if (!userControlled && wholeOrder) {
        await Promise.all([...spaces.values()].map(async opening => {
          try {
            await (await opening).closeTransient();
          } catch (error) {
            if (!isUserControlError(error)) console.error('本单临时页面清理未完成：', error.message);
          }
        }));
      }
    } catch (error) {
      if (!failure && !isUserControlError(error)) throw error;
    } finally {
      releaseCustomer?.();
      if (customerTask) {
        try {
          await settleOrderTask(customerTask, customerWorkDone || releaseEphemeral || releaseForInsufficientBalance, userControlled);
        } catch (error) {
          if (!isUserControlError(error)) console.error('本单客户临时空间收尾未完成：', error.message);
        }
      }
      if (creatorTask) {
        try {
          await settleOrderTask(creatorTask, releaseEphemeral, userControlled);
        } catch (error) {
          if (!isUserControlError(error)) console.error('本单达人临时空间收尾未完成：', error.message);
        }
      }
      if (!session) {
        try {
          if (!userControlled) await browser.handOff();
        } catch (error) {
          if (!failure && !isUserControlError(error)) throw error;
        } finally {
          releaseOrder?.();
        }
      } else releaseOrder?.();
    }
  }
}
