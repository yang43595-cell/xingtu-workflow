import { statSync } from 'node:fs';
import { setTimeout as pause } from 'node:timers/promises';
import { accountFor, categoryOf } from './category.mjs';
import { button, check, creatorLoginError, exactText, managedPage, openCreatorTask, readCreatorTask, recoverTabs, snapshot, submissionUrl, visible } from './browser.mjs';
import { draftMatchesSource } from './draft-media.mjs';
import { readCustomerDeliveryAudits } from './customer-actions.mjs';
import { captionFor, matchesCaption, matchesEditorTask, pageHasCreatorIdentity, prepareVerifiedEditor, readEditor, verifyEditorContext } from './.agents/skills/xingtu-prepare-video/scripts/editor.mjs';
import { resolveVideo } from './.agents/skills/xingtu-prepare-video/scripts/source.mjs';
import { resolveApiSource } from './source-api.mjs';

const douyinOrigin = 'https://creator.douyin.com';
const uploadPath = '/creator-micro/content/upload';
const editorPath = '/creator-micro/content/post/video';
const uploadInput = 'input[type="file"]';
const draftPrompt = '继续编辑';
const publishButton = button('发布');

function pageOrder(url, path) {
  const target = URL.parse(url);
  if (!target || target.origin !== douyinOrigin || target.pathname !== path) return null;
  const id = target.searchParams.get('order_id');
  return /^\d+$/.test(id ?? '') ? id : null;
}

function previewReady() {
  const video = document.querySelector('video');
  return video && Number.isFinite(video.duration) && video.duration > 0 && video.videoWidth > 0;
}

async function openVideoPreview(page) {
  const open = () => page.click(exactText('预览视频'), { label: '打开本单视频预览' });
  try {
    await open();
  } catch (error) {
    if (!/(?:dialog|overlay) intercepts pointer events/i.test(error.message)) throw error;
    if (await page.evaluate(previewReady)) return;
    const closed = await page.evaluate(() => {
      const dialogs = [...document.querySelectorAll('dialog[open], [role="dialog"], [aria-modal="true"]')]
        .filter(dialog => dialog.getClientRects().length && getComputedStyle(dialog).visibility === 'visible');
      if (dialogs.length !== 1) return false;
      const [dialog] = dialogs;
      if (dialog.querySelector('video') || /扫码|验证码|安全验证|权限请求/.test(dialog.innerText)) return false;
      const buttons = [...dialog.querySelectorAll('button, [role="button"]')].filter(button =>
        button.getClientRects().length && getComputedStyle(button).visibility === 'visible' &&
        !button.disabled && button.getAttribute('aria-disabled') !== 'true' &&
        /^(?:关闭|Close)$/i.test((button.getAttribute('aria-label') || button.title || button.textContent).trim()));
      if (buttons.length !== 1) return false;
      buttons[0].click();
      return true;
    });
    if (!closed) throw error;
    await open();
  }
}

function uploadState(previewOnly) {
  const lines = (document.body?.innerText ?? '').split('\n').map(line => line.trim());
  if (lines.some(line => /^上传失败[，,]\s*重新上传$/.test(line))) return 'failed';
  if (lines.some(line => /^(?:视频)?上传中|^正在上传/.test(line))) return false;
  const video = document.querySelector('video');
  if (previewOnly) return Boolean(video && Number.isFinite(video.duration) && video.duration > 0 && video.videoWidth > 0);
  if (lines.some(line => /^(?:视频)?(?:上传完成|上传成功|转码中)[！!。… .]*$/.test(line))) return true;
  return Boolean(video && /^https?:/.test(video.currentSrc) && video.readyState >= 1);
}

const uploadFailureEvidence = '同单抖音页面明确显示「上传失败，重新上传」';

export async function waitForPreview(page, timeout, interval = 1500, ready = previewReady, argument) {
  const deadline = Date.now() + timeout;
  do {
    try {
      const state = await page.evaluate(ready, argument);
      if (state === 'failed') throw Object.assign(new Error(uploadFailureEvidence), { code: 'XINGTU_UPLOAD_FAILED' });
      if (state === true) return true;
    } catch (error) {
      if (!/EGO_PAGE_(?:UNRESPONSIVE|EVALUATION_TIMED_OUT)/.test(String(error))) throw error;
    }
    const remaining = deadline - Date.now();
    if (remaining <= 0) return false;
    await pause(Math.min(interval, remaining));
  } while (true);
}

function publishEnabled() {
  const controls = [...document.querySelectorAll('button')].filter(item => item.innerText.trim() === '发布' && item.getClientRects().length > 0);
  return controls.length === 1 && !controls[0].disabled && controls[0].getAttribute('aria-disabled') !== 'true';
}

async function reloadDetail(detail) {
  try {
    await detail.reload();
  } catch (error) {
    if (!/reload timed out.*waiting for load/i.test(error?.message ?? '')) throw error;
  }
}

export async function openUpload(task, detail, taskId, taskTitle, creator, {
  timeout = 30000, interval = 250, expectedOrder,
} = {}) {
  const uploadButton = button('立即投稿');
  let contents = await snapshot(detail);
  if (!contents.includes('立即投稿')) {
    // The same creator tab can still show its pre-order state.
    await readCreatorTask(detail, taskId, taskTitle, creator);
    await reloadDetail(detail);
    await readCreatorTask(detail, taskId, taskTitle, creator);
    contents = await snapshot(detail);
  }
  if (contents.includes('您是否已完成视频上传')) {
    const hasUploadPrompt = await detail.evaluate(() => {
      const prompts = [...document.querySelectorAll('[role="dialog"]')].filter(dialog =>
        dialog.getClientRects().length && dialog.innerText.includes('您是否已完成视频上传'));
      return prompts.length === 1;
    });
    check(hasUploadPrompt, '未能唯一确认原任务的上传状态提示');
    await detail.click(button('Close'), { label: '关闭原任务上传状态提示' });
  }
  await detail.waitForSelector(uploadButton, visible);
  const acknowledgement = button('我知道了');
  const opened = new Map();
  const capturePopups = result => {
    for (const popup of result?.popups ?? []) {
      if (!opened.has(popup.label)) opened.set(popup.label, task.page(popup.label));
    }
  };
  const recoverPopup = await task.watchUploadPopup?.(detail);
  let nextPopupCheck = Date.now() + 1000;
  const deadline = Date.now() + timeout;
  void detail.waitForEvent('popup', { timeout })
    .then(popup => { opened.set(popup.label, popup); }, () => {});
  capturePopups(await detail.click(uploadButton, { label: '打开该单抖音投稿' }));
  let acknowledged = false;
  do {
    if (!opened.size && recoverPopup && Date.now() >= nextPopupCheck) {
      const popup = await recoverPopup();
      if (popup) opened.set(popup.label, popup);
      nextPopupCheck = Date.now() + 1500;
    }
    const candidates = new Map(opened);
    candidates.set(detail.label, detail);
    const candidateUrls = await Promise.all([...candidates.values()].map(async page => {
      const url = await page.url();
      return { page, url, orderId: pageOrder(url, uploadPath) ?? pageOrder(url, editorPath) };
    }));
    const uploads = candidateUrls.filter(item => item.orderId);
    check(uploads.length < 2, '星图返回多个新投稿窗口，请核对本单');
    const [upload] = uploads;
    if (upload) {
      check(!expectedOrder || expectedOrder === upload.orderId, '星图新打开的抖音订单与登记表不一致');
      if (upload.page !== detail) task.trackPopup?.(upload.page);
      return { page: upload.page, orderId: upload.orderId };
    }
    for (const item of candidateUrls) {
      if (item.page === detail) continue;
      const parsed = URL.parse(item.url);
      if (parsed?.origin === douyinOrigin && (parsed.pathname === '/' || parsed.pathname.startsWith('/login')) &&
          typeof item.page.evaluate === 'function') {
        const needsLogin = await item.page.evaluate(() =>
          /扫码登录|验证码登录|密码登录|登录后即可/.test(document.body?.innerText ?? '')).catch(() => false);
        if (needsLogin) throw creatorLoginError(creator, '抖音创作者中心');
      }
    }
    if (!acknowledged && await detail.evaluate(() => [...document.querySelectorAll('button, [role="button"]')]
      .some(control => control.getClientRects().length && control.innerText.trim() === '我知道了'))) {
      capturePopups(await detail.click(acknowledgement, { label: '确认上传声明提示' }));
      acknowledged = true;
    }
    const remaining = deadline - Date.now();
    if (remaining <= 0) break;
    await new Promise(resolve => setTimeout(resolve, Math.min(interval, remaining)));
  } while (true);
  throw new Error('星图没有返回新的抖音投稿窗口，请在原任务核实投稿入口');
}

async function findEditor(task, orderId, savedPage) {
  const isSavedDraft = tab => {
    const url = URL.parse(tab.url);
    return savedPage && tab.label === savedPage && url?.origin === douyinOrigin &&
      url.pathname === editorPath && !url.searchParams.has('order_id') && url.searchParams.get('enter_from') === 'draft';
  };
  const tabs = await recoverTabs(task, tab => pageOrder(tab.url, editorPath) === orderId || isSavedDraft(tab));
  let bound = tabs.filter(tab => pageOrder(tab.url, editorPath) === orderId);
  if (bound.length > 1) {
    const inspected = await Promise.all(bound.map(async tab => {
      const page = await managedPage(task, tab);
      const hasCaption = typeof page.evaluate === 'function'
        ? await page.evaluate(() => {
            const box = document.querySelector('[contenteditable="true"]');
            return (box?.innerText?.replace(/[\u200B-\u200D\uFEFF\s]/g, '')?.length ?? 0) > 0;
          }).catch(() => false)
        : false;
      return { tab, page, isSaved: Boolean(savedPage && tab.label === savedPage), hasCaption };
    }));
    const withCaption = inspected.filter(item => item.hasCaption);
    const keeper = (withCaption.length === 1 ? withCaption[0] : inspected.find(item => item.isSaved && item.hasCaption)) ??
      (withCaption.length === 0 ? inspected.find(item => item.isSaved) ?? inspected.at(-1) : null);
    if (keeper) {
      for (const item of inspected) {
        if (item !== keeper && !item.hasCaption && typeof item.page.close === 'function') {
          await item.page.close().catch(() => {});
        }
      }
      bound = [keeper.tab];
    }
  }
  check(bound.length < 2, '存在多个同单抖音编辑页，请核对保留哪一个');
  const tab = bound[0] ?? tabs.find(isSavedDraft);
  return tab ? managedPage(task, tab) : null;
}

export async function prepareCreatorVideo(task, record, { commit, beforeCommit, clearPendingRetry, saveUploadSelection, sheetCopy, caption, verifiedDraft, acquireUploadSlot },
  { resolveSource = resolveVideo, prepareEditor = prepareVerifiedEditor,
    awaitPreview = (page, timeout) => waitForPreview(page, timeout, 1500, uploadState, true),
    awaitUpload = (page, timeout) => waitForPreview(page, timeout, 1500, uploadState, false) } = {}) {
  const { taskId } = record;
  const sourceReceipt = record.receipts['source-verified'];
  const { videoId, copiedPath, sDrivePath } = sourceReceipt;
  const { path: sourcePath, bytes } = sourceReceipt.apiFile
    ? resolveApiSource(sourceReceipt) : resolveSource(videoId, copiedPath ?? sDrivePath);
  const source = { path: sourcePath, bytes, modifiedAt: statSync(sourcePath).mtimeMs };
  const { taskTitle } = record;
  let { pending } = record;
  const { creator } = accountFor(record.identity);
  const confirmed = verifiedDraft?.taskId === taskId && verifiedDraft.videoId === videoId ? verifiedDraft : null;
  let orderId = pending?.attempt?.orderId ?? record.verifiedOrder?.orderId ?? record.identity.orderId ?? confirmed?.orderId;
  let attempt = pending?.attempt;
  let page = orderId ? await findEditor(task, orderId, attempt?.page ?? confirmed?.page) : null;
  if (!page && orderId) {
    const matches = tab => pageOrder(tab.url, uploadPath) === orderId && (pending
      ? Boolean(attempt?.page) && tab.label === attempt.page : tab.openedBy === 'agent' && Boolean(tab.label));
    const uploads = task.peekTabs ? await task.peekTabs(matches) : (await task.tabs()).filter(matches);
    check(uploads.length < 2, '存在多个同单抖音上传页，请核对保留哪一个');
    const [tab] = uploads;
    if (tab) {
      const candidate = await managedPage(task, tab);
      const candidateSnapshot = pending ? '' : await snapshot(candidate);
      const domCreator = pending || candidateSnapshot.includes(creator) ? true : await pageHasCreatorIdentity(candidate, creator);
      if (pending || matchesEditorTask(candidateSnapshot, taskTitle, creator, domCreator)) {
        const [bound] = await recoverTabs(task, current => current.label === tab.label && matches(current));
        if (bound) page = candidate;
      }
    }
  }
  if (!page && pending) {
    if (!clearPendingRetry) return { status: '待核实', stage: 'video-ready', orderId };
    const detail = await openCreatorTask(task, taskId, taskTitle, creator);
    const works = await observeCreatorWorks(detail, 4000);
    const alreadySubmitted = (works ?? []).some(work =>
      (postStatus.test(work.status ?? '') || work.status === rejectedStatus) &&
      (!orderId || !work.orderIds?.length || work.orderIds.includes(orderId)));
    if (alreadySubmitted) {
      return { status: '待核实', stage: 'video-ready', orderId, reason: '星图作品列表已有记录，请核对是否对应本单' };
    }
    await clearPendingRetry('原抖音上传标签页已不存在且星图确认尚无已提交作品，重新打开同单投稿窗口');
    pending = null;
    attempt = undefined;
    commit = true;
    const opened = await openUpload(task, detail, taskId, taskTitle, creator, { expectedOrder: orderId });
    ({ page, orderId } = opened);
    if (page.targetId && page.targetId !== detail.targetId) {
      await task.closeOwned?.([page.label], tab => tab.targetId === detail.targetId);
    }
  }
  if (!page) {
    const detail = await openCreatorTask(task, taskId, taskTitle, creator);
    const opened = await openUpload(task, detail, taskId, taskTitle, creator, { expectedOrder: orderId });
    ({ page, orderId } = opened);
    // The independent Douyin tab is now bound to the order. A later receipt
    // check reopens Xingtu by task ID, so the upload launcher has finished.
    if (page.targetId && page.targetId !== detail.targetId) {
      await task.closeOwned?.([page.label], tab => tab.targetId === detail.targetId);
    }
  }
  const context = { taskTitle, orderId, creator, category: categoryOf(record.identity) };
  const ownSelection = attempt?.selected === true && attempt.page === page.label &&
    attempt.taskId === taskId && attempt.videoId === videoId && attempt.orderId === orderId &&
    attempt.source?.path === source.path && attempt.source.bytes === source.bytes && attempt.source.modifiedAt === source.modifiedAt;
  const previewTimeout = bytes >= 200 * 1024 * 1024 ? 300000 : 120000;
  let uploadMode = ownSelection ? 'uploaded' : 'reused';
  let selectOriginal = false;
  if (pageOrder(await page.url(), uploadPath)) {
    const inspectSavedDraft = Boolean(pending || confirmed?.orderId === orderId);
    if (!pending) {
      await page.waitForFunction((allowDraft) => (allowDraft && document.body?.innerText.includes('继续编辑')) ||
        Boolean(document.querySelector('input[type="file"]')), inspectSavedDraft, { timeout: visible.timeout });
    }
    if (inspectSavedDraft && (await snapshot(page)).includes('text "继续编辑"')) {
      await page.click(exactText(draftPrompt), { label: '核对现有投稿草稿' });
    } else if (!pending) {
      if (!commit) return { status: '待确认', stage: 'video-ready', taskId, orderId, videoId };
      selectOriginal = true;
    }
  }

  const alreadyRetried = record.retryChecks?.some(item =>
    item.evidence === uploadFailureEvidence && item.attempt?.orderId === orderId);
  let retrying = false;
  for (;;) {
    try {
      if (selectOriginal) {
        await page.waitForSelector(uploadInput, { state: 'attached', timeout: visible.timeout });
        const release = await acquireUploadSlot?.();
        try {
          const url = await page.url();
          const boundOrder = pageOrder(url, uploadPath) ?? (retrying ? pageOrder(url, editorPath) : null);
          check(boundOrder === orderId, '上传前页面已经离开本单');
          if (retrying && pageOrder(url, editorPath)) await verifyEditorContext(page, context);
          const selection = { taskId, videoId, orderId, page: page.label, source };
          await beforeCommit(selection);
          await page.setInputFiles(uploadInput, [sourcePath]);
          const selectedSource = statSync(sourcePath);
          check(selectedSource.size === source.bytes && selectedSource.mtimeMs === source.modifiedAt,
            '选择文件期间原片发生变化，请核对同单上传');
          await saveUploadSelection(selection);
          uploadMode = 'uploaded';
          if (retrying) await page.waitForFunction(() => !document.body?.innerText
            .split('\n').some(line => /^上传失败[，,]\s*重新上传$/.test(line.trim())), undefined, { timeout: visible.timeout });
          if (!await awaitUpload(page, previewTimeout)) {
            return { status: '待核实', stage: 'video-ready', orderId, page: page.label, reason: '尚未读到本单上传完成状态' };
          }
        } finally {
          release?.();
        }
      }
      if (!await awaitPreview(page, previewTimeout)) {
        return { status: '待核实', stage: 'video-ready', orderId, page: page.label, reason: '同单视频预览尚未就绪' };
      }
      break;
    } catch (error) {
      if (error.code !== 'XINGTU_UPLOAD_FAILED' || retrying || alreadyRetried ||
          uploadMode !== 'uploaded' || !clearPendingRetry) throw error;
      const url = await page.url();
      check((pageOrder(url, uploadPath) ?? pageOrder(url, editorPath)) === orderId, '重传前未核实原抖音订单');
      if (pageOrder(url, editorPath)) await verifyEditorContext(page, context);
      await clearPendingRetry(uploadFailureEvidence);
      retrying = selectOriginal = true;
    }
  }
  await verifyEditorContext(page, context);
  if (uploadMode === 'reused') {
    const reviewed = confirmed?.orderId === orderId;
    if (!reviewed && !await draftMatchesSource(page, sourcePath, await readEditor(page))) {
      return { status: '草稿待核对', stage: 'video-ready', taskId, orderId, videoId, page: page.label };
    }
  }
  const editor = await prepareEditor(page, { ...context, sheetCopy, caption, contextVerified: true });
  await page.waitForFunction(publishEnabled, undefined, { timeout: visible.timeout });
  return { taskId, orderId, videoId, uploadMode, editor, page: page.label, publishEnabled: true, issues: ['投稿时按飞书「是否含AI生成」设置声明'] };
}

const postStatus = /^(发布成功|已发布|投稿成功|视频审核中|审核中|平台审核中|审核通过|已投稿|待客户审核|客户确认中|作品审核中|作品已提交|内容已发布|提交成功|待审核|结果公示中|已完成|已结算|已结束)$/;
export const pendingSubmittedWorkStatus = /^(发布成功|已发布|投稿成功|视频审核中|审核中|平台审核中|已投稿|待客户审核|作品审核中|作品已提交|内容已发布|提交成功|待审核)$/;
const rejectedStatus = '平台审核拒绝';
export const rejectedWorkStatus = /^(?:平台审核拒绝|客户已拒绝|客户审核拒绝|审核不通过|审核未通过)$/;
const normalizedWork = value => value?.replace(/\s+/g, '');

export function readCreatorOrderSnapshot(contents, taskId) {
  const lines = contents.split('\n').map(line => line.trim());
  const taskLine = lines.findIndex(line => line === `text "任务ID：${taskId}"` || line === `text "任务ID:${taskId}"`);
  const title = lines[taskLine - 1]?.match(/^text "(.+)"$/)?.[1];
  const quote = lines.findIndex(line => line === 'text "达人报价"');
  const delivery = lines.findIndex(line => line === 'text "请制作视频，交付截止时间"');
  const date = lines[delivery + 1]?.match(/^text "(\d{4})年(\d{1,2})月(\d{1,2})日"$/);
  if (!title || quote < 0 || !/^text "[¥￥]300(?:\.00)?"$/.test(lines[quote + 1]) || delivery < 0 || !date) return null;
  return { title, price: 300, deliveryDate: [date[1], date[2].padStart(2, '0'), date[3].padStart(2, '0')].join('-') };
}

async function readCreatorWorks(detail) {
  const works = await detail.evaluate(() => {
    const list = document.querySelector('.video-list');
    if (!list) return null;
    return [...list.querySelectorAll('.video-info')].map(card => ({
      caption: card.querySelector('.video-title')?.innerText?.trim(),
      statusNodes: [...card.querySelectorAll('.status-text')].map(node => node.innerText?.trim()).filter(Boolean),
      cardText: card.innerText ?? '',
      time: card.querySelector('.video-time')?.innerText?.trim(),
      orderIds: [...card.querySelectorAll('a[href]')].map(link => URL.parse(link.href))
        .filter(url => url?.origin === 'https://creator.douyin.com').map(url => url.searchParams.get('order_id')).filter(Boolean),
    }));
  });
  return works?.map(({ statusNodes, cardText, ...work }) => ({
    ...work, status: creatorWorkStatus(statusNodes, cardText),
  })) ?? null;
}

export function creatorWorkStatus(statusNodes = [], cardText = '') {
  const lines = [...statusNodes, ...cardText.split(/\r?\n/).map(line => line.trim())];
  const rejection = lines.find(text => /^(平台审核拒绝|客户已拒绝|客户审核拒绝)$/.test(text));
  if (rejection) return rejection;
  const delivery = lines.find(text => /^(客户确认中|结果公示中|视频待发布|待视频发布|已发布|已完成|已结算|已结束)$/.test(text));
  if (delivery) return delivery;
  if (lines.some(text => /^审核(?:未|不)通过(?:\s+审核失败原因)?$/.test(text))) return '审核未通过';
  return statusNodes.at(-1);
}

export async function observeCreatorWorks(detail, timeout = visible.timeout, interval = 750) {
  const deadline = Date.now() + timeout;
  let works;
  do {
    works = await readCreatorWorks(detail);
    if (works?.some(work => postStatus.test(work.status ?? '') || rejectedWorkStatus.test(work.status ?? ''))) return works;
    const remaining = deadline - Date.now();
    if (remaining <= 0) return works;
    await pause(Math.min(interval, remaining));
  } while (true);
}

export async function inspectCreatorOrder(task, record) {
  const taskId = record.taskId ?? record.identity.taskId;
  const { creator } = accountFor(record.identity);
  let detail;
  try {
    detail = await openCreatorTask(task, taskId, record.taskTitle, creator, 6000);
  } catch (error) {
    if (/waitForFunction timed out/.test(error.message)) return null;
    throw error;
  }
  const order = readCreatorOrderSnapshot(await snapshot(detail), taskId);
  if (!order || record.taskTitle && record.taskTitle !== order.title) return null;
  // The platform renders an empty list wrapper before it loads submitted works.
  const works = await observeCreatorWorks(detail);
  if (!works) return null;
  const evidence = { ...order, taskId, creator, videoId: record.identity.videoId, status: '已下单',
    evidence: `达人详情 ${taskId} 显示该账号报价 ¥300、已进入制作视频并读取交付截止日 ${order.deliveryDate}` };
  const expectedOrder = record.identity.orderId;
  const knownTitle = record.videoTitle?.title ?? record.identity.specifiedTitle;
  const expectedCaption = knownTitle ? captionFor({ sheetCopy: knownTitle, category: categoryOf(record.identity) }) : null;
  const normalized = value => value?.replace(/\s+/g, '');
  const submitted = works.filter(work => postStatus.test(work.status ?? '') || work.status === rejectedStatus);
  const bound = submitted.filter(work => expectedOrder && expectedCaption &&
    work.orderIds.length > 0 && work.orderIds.every(id => id === expectedOrder) &&
    normalized(work.caption) === normalized(expectedCaption));
  if (bound.length === 1 && postStatus.test(bound[0].status)) return { ...evidence, orderId: expectedOrder, post: {
    taskId, orderId: expectedOrder, videoId: evidence.videoId, creator, defaultCover: null,
    platformStatus: bound[0].status, evidence: `该任务作品卡的订单入口 ${expectedOrder}、完整作品简介和审核状态均已回读`,
  } };
  if (submitted.length) return { ...evidence, ambiguousPost: true };
  return evidence;
}

function postEvidence(contents, workText) {
  const lines = contents.split('\n').filter(line => line.trim());
  const titles = lines.flatMap((line, index) => {
    const text = line.match(/^(\s*)text "(.*)"$/);
    if (!text || text[2] !== workText && !text[2].startsWith(workText + ' ') && !text[2].startsWith(workText + '#')) return [];
    return [{ index, indent: text[1].length, title: text[2] }];
  });
  if (titles.length !== 1) return null;
  const [{ index, indent, title }] = titles;
  // 星图将作品文案、时间和审核状态放在同一个容器。越过容器会读到其他作品。
  let time;
  for (const line of lines.slice(index + 1)) {
    const depth = line.length - line.trimStart().length;
    if (depth < indent) break;
    if (depth !== indent) continue;
    const text = line.trim().match(/^text "(.*)"$/)?.[1];
    if (!text) continue;
    if (/^\d{4}-\d{2}-\d{2}\s+\d{2}:\d{2}(?::\d{2})?$/.test(text)) time = text;
    if (time && (postStatus.test(text) || text === rejectedStatus)) return { status: text, title, time };
  }
  return null;
}

export function matchReviewWork(works, { caption, time, orderId, singleTaskOrder = false }) {
  const compatible = (works ?? [])
    .filter(work => Boolean(work?.time) && (!work.orderIds?.length || (orderId && work.orderIds.every(id => id === orderId))))
    .sort((a, b) => b.time.localeCompare(a.time));
  if (caption) {
    const sameCaption = compatible.filter(work => normalizedWork(work.caption) === normalizedWork(caption));
    if (sameCaption.length === 1) {
      if (singleTaskOrder && rejectedWorkStatus.test(sameCaption[0].status ?? '') &&
          compatible.length > 1 && compatible[0].time > sameCaption[0].time &&
          compatible.slice(1).every(card => rejectedWorkStatus.test(card.status ?? ''))) {
        return compatible[0];
      }
      return sameCaption[0];
    }
    if (sameCaption.length > 1) {
      const [newest, ...older] = sameCaption;
      const olderAllRejected = older.every(card => rejectedWorkStatus.test(card.status ?? ''));
      if (olderAllRejected && (!rejectedWorkStatus.test(newest.status ?? '') || singleTaskOrder)) {
        return newest;
      }
      if (time) {
        const exact = sameCaption.filter(work => work.time === time);
        if (exact.length === 1) {
          if (rejectedWorkStatus.test(exact[0].status ?? '') && olderAllRejected && newest.time > time) {
            return newest;
          }
          return exact[0];
        }
      }
      return null;
    }
    return null;
  }
  if (orderId) {
    const byOrder = compatible.filter(work => work.orderIds?.length > 0 && work.orderIds.every(id => id === orderId));
    if (byOrder.length === 1) return byOrder[0];
    if (byOrder.length > 1) {
      const [newest, ...older] = byOrder;
      if (older.every(card => rejectedWorkStatus.test(card.status ?? '')) &&
          (!rejectedWorkStatus.test(newest.status ?? '') || singleTaskOrder)) {
        return newest;
      }
    }
  }
  return null;
}

async function rejectionReason(detail, work, hoverTimeout = 6000) {
  const target = await detail.evaluate(({ caption, time, status }) => {
    const normalize = value => value?.replace(/\s+/g, '');
    const cards = [...document.querySelectorAll('.video-list .video-info')].filter(card =>
      normalize(card.querySelector('.video-title')?.innerText) === normalize(caption) &&
      card.querySelector('.video-time')?.innerText.trim() === time);
    if (cards.length !== 1 || cards[0].querySelector('.status-text')?.innerText.trim() !== status) return null;
    for (const node of document.querySelectorAll('[data-xingtu-review-target]')) node.removeAttribute('data-xingtu-review-target');
    cards[0].setAttribute('data-xingtu-review-target', '');
    return '[data-xingtu-review-target] .status-text';
  }, work);
  if (!target) return null;
  await detail.hover(target);
  const selector = '[data-xingtu-review-target] .audit-ban-reason';
  try {
    await detail.waitForFunction(sel => Boolean(document.querySelector(sel)?.textContent.trim()), selector, { timeout: hoverTimeout });
  } catch (error) {
    if (/waitForFunction timed out/.test(error.message)) return null;
    throw error;
  }
  return detail.evaluate(({ caption, time, status, selector }) => {
    const card = document.querySelector('[data-xingtu-review-target]');
    const normalize = value => value?.replace(/\s+/g, '');
    return normalize(card?.querySelector('.video-title')?.innerText) === normalize(caption) &&
      card?.querySelector('.video-time')?.innerText.trim() === time &&
      card?.querySelector('.status-text')?.innerText.trim() === status
      ? document.querySelector(selector)?.textContent.trim() || null : null;
  }, { ...work, selector });
}

export function captionFromReviewRecord(record) {
  const receipt = record?.publication?.receipt;
  return receipt?.workCaption ??
    receipt?.evidence?.match(/作品「([\s\S]+)」显示 /)?.[1] ??
    record?.receipts?.['video-ready']?.editor?.caption ?? null;
}

async function drawerRejectionReason(detail, work) {
  if (typeof detail.evaluate !== 'function') return null;
  const clicked = await detail.evaluate(({ caption, time }) => {
    for (const closeBtn of document.querySelectorAll('.el-drawer__close-btn, .el-dialog__headerbtn')) {
      if (closeBtn.getClientRects().length > 0) closeBtn.click();
    }
    const normalize = value => value?.replace(/\s+/g, '');
    const cards = [...document.querySelectorAll('.video-list .video-info')].filter(card =>
      normalize(card.querySelector('.video-title')?.innerText) === normalize(caption) &&
      card.querySelector('.video-time')?.innerText.trim() === time);
    if (cards.length !== 1) return false;
    const trigger = [...cards[0].querySelectorAll('a, button, span, [role="button"]')]
      .find(node => /审核失败原因|查看详情/.test(node.innerText?.trim() ?? '') && node.getClientRects().length > 0);
    if (!trigger) return false;
    trigger.click();
    return true;
  }, work).catch(() => false);
  if (!clicked) return null;
  if (typeof detail.waitForFunction === 'function') {
    await detail.waitForFunction(() => [...document.querySelectorAll('[role="dialog"], .el-drawer, .el-dialog')]
      .some(el => el.getClientRects().length > 0 && /巨量千川预审|审核未通过|不通过/.test(el.innerText)),
    undefined, { timeout: 5000 }).catch(() => {});
  }
  const drawerText = await detail.evaluate(() => {
    const drawer = [...document.querySelectorAll('[role="dialog"], .el-drawer, .el-dialog')]
      .find(el => el.getClientRects().length > 0 && /巨量千川预审|审核未通过|不通过/.test(el.innerText));
    const text = drawer?.innerText ?? '';
    for (const closeBtn of document.querySelectorAll('.el-drawer__close-btn, .el-dialog__headerbtn')) {
      if (closeBtn.getClientRects().length > 0) closeBtn.click();
    }
    return text;
  }).catch(() => '');
  const audits = readCustomerDeliveryAudits(drawerText);
  return audits.state === 'rejected' ? audits.reason : null;
}

async function resolveRejectedWorkReason(detail, work) {
  if (!rejectedWorkStatus.test(work.status ?? '')) return null;
  if (/^审核(?:未|不)通过$/.test(work.status)) return drawerRejectionReason(detail, work);
  const isPlatformBan = work.status === rejectedStatus;
  const hovered = await rejectionReason(detail, work, isPlatformBan ? 6000 : 1500);
  if (hovered) return hovered;
  const fromDrawer = await drawerRejectionReason(detail, work);
  if (fromDrawer) return fromDrawer;
  // Customer rejections ('客户已拒绝') often carry no platform ban tooltip; use the status text directly.
  return isPlatformBan ? null : work.status;
}

export async function inspectPublicationReview(task, record, {
  singleTaskOrder = false, knownWorkTime = null, alreadyRejected = false,
} = {}) {
  const receipt = record.publication.receipt;
  const caption = captionFromReviewRecord(record);
  if (!caption && !receipt.orderId) return null;
  const detail = await openCreatorTask(task, receipt.taskId, record.taskTitle, receipt.creator, 8000);
  const works = await observeCreatorWorks(detail, 6000);
  const effectiveTime = knownWorkTime && (!receipt.workPublishedAt || knownWorkTime > receipt.workPublishedAt)
    ? knownWorkTime
    : receipt.workPublishedAt;
  const work = matchReviewWork(works ?? [], { caption, time: effectiveTime, orderId: receipt.orderId, singleTaskOrder });
  if (!work) return null;
  const skipReasonHover = alreadyRejected && rejectedWorkStatus.test(work.status ?? '') &&
    (!knownWorkTime || work.time === knownWorkTime);
  const reason = skipReasonHover ? null : await resolveRejectedWorkReason(detail, work);
  return { status: work.status, time: work.time, reason };
}

export function matchLegacyPendingReview(works, receipt, singleTaskOrder) {
  if (!receipt.itemId || !singleTaskOrder || works?.length !== 1) return null;
  const [work] = works;
  if (work.status !== '客户确认中' || !work.time || !work.caption ||
      work.orderIds?.some(id => id !== receipt.orderId)) return null;
  return { status: work.status, time: work.time, caption: work.caption, verifyCustomerItem: true };
}

export async function inspectCreatorTaskBatch(page, { taskId, taskTitle, creator, entries }) {
  try {
    await page.goto(submissionUrl(taskId).href);
  } catch (error) {
    if (!/goto timed out.*waiting for load/i.test(error?.message ?? '')) throw error;
  }
  await readCreatorTask(page, taskId, taskTitle, creator, 8000);
  const works = await observeCreatorWorks(page, 4000);
  const results = new Map();
  for (const entry of entries) {
    const receipt = entry.record.publication.receipt;
    const caption = captionFromReviewRecord(entry.record);
    if (!caption && !receipt.orderId) {
      results.set(entry.key, null);
      continue;
    }
    const effectiveTime = entry.knownWorkTime && (!receipt.workPublishedAt || entry.knownWorkTime > receipt.workPublishedAt)
      ? entry.knownWorkTime
      : receipt.workPublishedAt;
    const verifiedWork = entry.verifiedWork;
    const work = verifiedWork
      ? works?.find(card => card.time === verifiedWork.time && normalizedWork(card.caption) === normalizedWork(verifiedWork.caption) &&
        !card.orderIds?.some(id => id !== receipt.orderId))
      : matchReviewWork(works ?? [], {
        caption, time: effectiveTime, orderId: receipt.orderId, singleTaskOrder: Boolean(entry.singleTaskOrder),
      });
    if (!work) {
      const provisional = !caption && !effectiveTime
        ? matchLegacyPendingReview(works, receipt, entry.singleTaskOrder) : null;
      results.set(entry.key, provisional);
      continue;
    }
    const skipReasonHover = Boolean(entry.alreadyRejected) && rejectedWorkStatus.test(work.status ?? '') &&
      (!entry.knownWorkTime || work.time === entry.knownWorkTime);
    const reason = skipReasonHover ? null : await resolveRejectedWorkReason(page, work);
    results.set(entry.key, { status: work.status, time: work.time, reason });
  }
  return results;
}

// A rejected first cut and its approved replacement may have identical captions.
export function matchPublishedReplacement(works, editor, orderId) {
  if (!orderId || editor?.orderId !== orderId || !editor.caption?.trim() || !Array.isArray(works) || works.length < 2) return null;
  if (works.some(work => !work.time || work.orderIds?.some(id => id !== orderId) ||
      normalizedWork(work.caption) !== normalizedWork(editor.caption))) return null;
  const current = matchReviewWork(works, { caption: editor.caption, orderId });
  if (!current || !/^(结果公示中|已发布|已完成|已结算|已结束)$/.test(current.status)) return null;
  if (!works.every(work => work === current || (work.time < current.time && rejectedWorkStatus.test(work.status)))) return null;
  return { status: current.status, title: current.caption, time: current.time };
}

async function readPost(detail, { taskId, taskTitle, orderId, videoTitle, editor, creator }, waitForReview) {
  await readCreatorTask(detail, taskId, taskTitle, creator);
  const captionLead = editor?.caption?.split(/\s*#[\p{L}\p{M}\p{N}_]+/u)[0].trim();
  const workText = editor?.title || captionLead || videoTitle?.title;
  check(workText, '缺少已验收作品文案，无法核对投稿回执');
  const retryDelays = [1500, 2500, 4000, 5000];
  let rejection;
  for (let attempt = 0; attempt < (waitForReview ? 5 : 1); attempt++) {
    if (attempt) {
      await detail.waitForTimeout(retryDelays[attempt - 1] ?? 5000);
      await reloadDetail(detail);
      await readCreatorTask(detail, taskId, taskTitle, creator);
    }
    if (waitForReview) {
      try {
        await detail.waitForFunction(text => document.body.innerText.includes(text), workText, { timeout: 1200 });
      } catch (error) {
        if (!String(error).includes('waitForFunction timed out')) throw error;
      }
    }
    const contents = await snapshot(detail);
    const evidence = postEvidence(contents, workText);
    if (!evidence) {
      if (attempt === (waitForReview ? 4 : 0) && editor?.orderId === orderId && orderId &&
          contents.split('\n').filter(line => line.trimStart().startsWith('text "' + workText)).length > 1) {
        const replacement = matchPublishedReplacement(await readCreatorWorks(detail), editor, orderId);
        if (replacement) return replacement;
      }
      continue;
    }
    if (evidence.status !== rejectedStatus) return evidence;
    // An immediate rejection is a completed submission as well, once the same card gives its reason.
    rejection = evidence;
    const work = matchReviewWork(await readCreatorWorks(detail) ?? [], { caption: evidence.title, time: evidence.time, orderId });
    const reason = work && await rejectionReason(detail, work);
    if (reason) return { ...evidence, reason };
  }
  return rejection ?? null;
}

function checkedCoverPreviews(contents) {
  const previews = contents.slice(contents.indexOf('text "设置封面"'), contents.indexOf('text "作品描述"'));
  if (previews.includes('text "选择封面"')) return null;
  if (!/\bimage\b[\s\S]{0,220}text "竖封面3:4"[\s\S]{0,420}\bimage\b[\s\S]{0,260}text "横封面4:3"/.test(previews)) return null;
  return previews.includes('封面不佳') ? ['平台提示封面不佳'] : [];
}

function readCoverCards() {
  const cards = [...document.querySelectorAll('[class*="coverControl-"]')]
    .filter(card => card.getClientRects().length);
  const ratios = ['竖封面3:4', '横封面4:3'];
  const previews = ratios.map(ratio => {
    const matches = cards.filter(card => card.querySelector('[class*="cover-tip-"]')?.textContent.trim() === ratio);
    if (matches.length !== 1) return null;
    const [card] = matches;
    const image = card.querySelector('[class*="background-"] img');
    if (!image?.getClientRects().length || !image.currentSrc || !image.naturalWidth || !image.naturalHeight ||
        card.innerText.includes('选择封面')) return null;
    return card;
  });
  if (previews.some(card => !card)) return null;
  return { saved: true, warning: previews.some(card => card.innerText.includes('封面不佳')) };
}

async function confirmCoverPreviews(page, contents) {
  const checked = checkedCoverPreviews(contents);
  if (checked) return checked;
  const cards = await page.evaluate(readCoverCards);
  if (cards?.saved !== true) return null;
  return cards.warning ? ['平台提示封面不佳'] : [];
}

function coverStep(contents) {
  if (contents.includes('text "横封面预览（4:3）"') && contents.includes(button('完成'))) return 'horizontal';
  if (contents.includes('text "竖封面预览（3:4）"') && contents.includes(button('设置横封面'))) return 'vertical';
  return null;
}

export async function saveDefaultCover(page, before = null) {
  before ??= await snapshot(page);
  const step = coverStep(before);
  if (!step) {
    const existing = await confirmCoverPreviews(page, before);
    if (existing) return existing;
    const cards = [...before.matchAll(/text "选择封面"\s+text "(竖封面3:4|横封面4:3)"/g)];
    if (cards.length === 2 && cards[0][1] === '竖封面3:4') {
      await page.click(`${exactText('选择封面')} >> nth=0`, { label: '打开默认竖封面' });
    } else {
      check(before.includes('text "竖封面3:4"') && before.includes('text "横封面4:3"'), '未核实两种默认封面入口');
      await page.click(exactText('竖封面3:4'), { label: '打开默认竖封面' });
    }
  }
  if (step !== 'horizontal') {
    await page.waitForSelector(button('设置横封面'), visible);
    await page.click(button('设置横封面'), { label: '采用默认竖封面' });
  }
  await page.waitForSelector(exactText('横封面预览（4:3）'), visible);
  await page.click(button('完成'), { label: '保存默认双封面' });
  await page.waitForSelector(button('设置竖封面'), { state: 'hidden', timeout: visible.timeout });
  const deadline = Date.now() + 5000;
  do {
    const confirmed = await confirmCoverPreviews(page, await snapshot(page));
    if (confirmed) return confirmed;
    await pause(300);
  } while (Date.now() < deadline);
  throw new Error('保存后未核实竖、横两张封面预览');
}

async function setDeclaration(page, declaration) {
  const label = declaration === 'ai' ? '内容由AI生成' : '无需添加自主声明';
  const contents = await snapshot(page);
  const current = contents.match(/text "自主声明"[\s\S]{0,370}?text "(请选择自主声明|内容由AI生成|无需添加自主声明)"/)?.[1];
  if (current === label || current === '请选择自主声明' && declaration === 'none') return;
  check(current, '未识别抖音编辑页的自主声明字段');
  await page.click(exactText(current), { label: '打开作品自主声明' });
  await page.waitForSelector(exactText(label), visible);
  await page.click(exactText(label), { label: '按飞书登记设置声明' });
  await page.click(button('确定'), { label: '保存作品自主声明' });
  const final = await snapshot(page);
  check(final.includes(`text "${label}"`) || declaration === 'none' && final.includes('text "请选择自主声明"'),
    '自主声明未回读到本单指定值');
}

const dailyPublishLimitPattern = /今天投稿次数已达到?上限|今日投稿次数已达上限|今天发布作品数已达上限/;

async function waitForDouyinPublishAccepted(page, timeout = 15000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    try {
      const url = URL.parse(await page.url());
      if (!url || url.pathname !== editorPath) return 'accepted';
      if (typeof page.evaluate === 'function') {
        const state = await page.evaluate(() => {
          const text = document.body?.innerText ?? '';
          if (/今天投稿次数已达到?上限|今日投稿次数已达上限|今天发布作品数已达上限/.test(text)) return 'daily-limit';
          const toasts = [...document.querySelectorAll('[class*="toast"], [role="alert"], [role="dialog"]')]
            .map(el => el.innerText?.trim() ?? '').join('\n');
          if (/今天投稿次数已达到?上限|今日投稿次数已达上限|今天发布作品数已达上限/.test(toasts)) return 'daily-limit';
          if (/发布成功|投稿成功|作品提交成功/.test(text)) return 'accepted';
          const buttons = [...document.querySelectorAll('button')].filter(b => b.innerText.trim() === '发布' && b.getClientRects().length > 0);
          return buttons.length === 0 ? 'accepted' : null;
        });
        if (state) return state;
      } else {
        return 'accepted';
      }
    } catch {
      return 'accepted';
    }
    await pause(200);
  }
  return null;
}

export async function publishCreatorVideo(task, context, {
  commit, beforeCommit, clearPendingPublish, saveEditor, reprepareVideo, caption, withPublish = run => run(),
}) {
  const { taskId, taskTitle, orderId, videoId, editorPage, declaration, creator, category } = context;
  let { editor } = context;
  let detail = await openCreatorTask(task, taskId, taskTitle, creator);
  if (context.pending || context.next === 'verify-post') await reloadDetail(detail);
  const evidence = await readPost(detail, context, Boolean(context.pending || context.next === 'verify-post' || context.recoveredOrder));
  const receipt = (result, defaultCover, issues = []) => ({ taskId, orderId, videoId, creator,
    defaultCover, platformStatus: result.status, workCaption: result.title, workPublishedAt: result.time,
    ...(result.reason ? { rejectionReason: result.reason } : {}),
    evidence: `星图任务 ${taskId} 作品「${result.title}」显示 ${result.status}`, issues });
  if (context.recoveredOrder && !context.pending) {
    const works = await readCreatorWorks(detail);
    if (!works || evidence || works.some(work => postStatus.test(work.status ?? '') || work.status === rejectedStatus)) {
      return { status: '平台已有作品或作品列表待核对', stage: 'posted', taskId, orderId, videoId };
    }
  }
  if (evidence?.status === rejectedStatus && !evidence.reason) {
    return { status: '待核实', stage: 'posted', taskId, orderId, videoId, reason: '平台拒绝原因尚未读到' };
  }
  if (evidence) return receipt(evidence, context.pending?.defaultCover ?? null);
  let page = await findEditor(task, orderId, editorPage);
  if (context.pending || context.next === 'verify-post') {
    const unsubmittedEditor = page && typeof page.evaluate === 'function' &&
      await page.evaluate(publishEnabled).catch(() => false);
    if (!unsubmittedEditor || !clearPendingPublish) {
      return { status: '待核实', stage: 'posted', taskId, orderId, videoId };
    }
    await clearPendingPublish('星图确认尚无已提交作品且原单抖音编辑页仍处于可发布编辑态');
    commit = true;
  }
  let reopenedDetailNeeded = false;
  if (!page && !context.pending && context.next !== 'verify-post' && !context.recoveredOrder && commit && typeof reprepareVideo === 'function') {
    const rechecked = await readPost(detail, context, true);
    if (rechecked?.status === rejectedStatus && !rechecked.reason) {
      return { status: '待核实', stage: 'posted', taskId, orderId, videoId, reason: '平台拒绝原因尚未读到' };
    }
    if (rechecked) return receipt(rechecked, null);
    const works = await observeCreatorWorks(detail, 4000);
    const sameOrderSubmitted = (works ?? []).some(work =>
      (postStatus.test(work.status ?? '') || rejectedWorkStatus.test(work.status ?? '')) &&
      work.orderIds?.includes(orderId));
    const detailContents = await snapshot(detail);
    if (sameOrderSubmitted || !detailContents.includes('立即投稿')) {
      return { status: '待核实', stage: 'posted', taskId, orderId, videoId, reason: '原抖音编辑页已丢失，请先核实星图投稿入口或已有作品状态' };
    }
    const reprepared = await reprepareVideo(task);
    if (!reprepared?.publishEnabled) {
      return reprepared ?? { status: '待核实', stage: 'posted', taskId, orderId, videoId };
    }
    editor = reprepared.editor;
    page = await findEditor(task, orderId, reprepared.page);
    reopenedDetailNeeded = true;
  }
  check(page, '未找到已核对的同单抖音编辑页');
  await verifyEditorContext(page, context);
  const initialEditor = await snapshot(page);
  // The previous attempt may have left the cover dialog in front of the video preview.
  const resumedCover = coverStep(initialEditor) ? await saveDefaultCover(page, initialEditor) : null;
  let draft = await readEditor(page);
  const publishReadyTimeout = Math.max(visible.timeout, 30000);
  if (!(draft.width > 0 && draft.height > 0 && Number.isFinite(draft.duration) && draft.duration > 0)) {
    if (!draft.width && (await snapshot(page)).includes('text "预览视频"')) {
      await openVideoPreview(page);
    }
    await page.waitForFunction(previewReady, undefined, { timeout: publishReadyTimeout });
    draft = await readEditor(page);
  }
  check(editor && Math.abs(draft.duration - editor.duration) <= 0.25 && draft.width === editor.width && draft.height === editor.height,
    `投稿前媒体规格与同单准备回执不一致（页面 ${draft.duration}s ${draft.width}×${draft.height}，回执 ${editor?.duration}s ${editor?.width}×${editor?.height}）`);
  let prepared = editor;
  const sheetCopy = context.videoTitle?.title;
  const useSelectedTitle = sheetCopy !== editor.sheetCopy || context.videoTitle?.source === 'specified';
  const configuredCaption = useSelectedTitle ? undefined : editor.caption ?? caption;
  const expectedCaption = captionFor({ category, creator, sheetCopy, caption: configuredCaption });
  if (!matchesCaption(editor, expectedCaption) || editor.sheetCopy !== sheetCopy || !matchesCaption(draft, expectedCaption)) {
    prepared = await prepareVerifiedEditor(page, { taskTitle, orderId, category, creator, sheetCopy, caption: configuredCaption });
    await saveEditor(prepared);
  }
  const issues = resumedCover ?? await saveDefaultCover(page);
  if (!declaration) return { status: '待填写是否含AI生成', stage: 'posted', taskId, orderId, videoId, defaultCover: true, issues };
  await setDeclaration(page, declaration);
  await page.waitForFunction(publishEnabled, undefined, { timeout: publishReadyTimeout });
  if (!commit) return { status: '待确认', stage: 'posted', taskId, orderId, videoId, defaultCover: true, issues };
  let publishOutcome = null;
  await withPublish(async () => {
    const currentUrl = URL.parse(await page.url());
    const validPath = currentUrl?.origin === douyinOrigin && currentUrl.pathname === editorPath &&
      (currentUrl.searchParams.get('order_id') ? currentUrl.searchParams.get('order_id') === orderId : currentUrl.searchParams.get('enter_from') === 'draft');
    check(validPath, '编辑页与本次星图投稿入口不一致');
    check(matchesCaption(await readEditor(page), prepared.caption), '投稿前未确认空白标题、简介及已生效话题');
    await beforeCommit({ taskId, orderId, videoId, defaultCover: true, declaration });
    await page.click(publishButton, { label: '发布该单抖音作品' });
    publishOutcome = await waitForDouyinPublishAccepted(page);
  });
  if (publishOutcome === 'daily-limit') {
    await clearPendingPublish?.('抖音创作者中心提示今天投稿次数已达到上限，请明天再试');
    return {
      status: '今日抖音投稿已达上限',
      stage: 'posted',
      dailyLimitReached: true,
      taskId,
      orderId,
      videoId,
      defaultCover: true,
      issues,
    };
  }
  if (reopenedDetailNeeded) {
    detail = await openCreatorTask(task, taskId, taskTitle, creator);
  } else {
    await reloadDetail(detail);
  }
  const submitted = await readPost(detail, { ...context, editor: prepared }, true);
  if (!submitted && typeof page.evaluate === 'function') {
    const hitLimitLate = await page.evaluate(patternSource => {
      const re = new RegExp(patternSource);
      return re.test(document.body?.innerText ?? '');
    }, dailyPublishLimitPattern.source).catch(() => false);
    if (hitLimitLate) {
      await clearPendingPublish?.('抖音创作者中心提示今天投稿次数已达到上限，请明天再试');
      return {
        status: '今日抖音投稿已达上限',
        stage: 'posted',
        dailyLimitReached: true,
        taskId,
        orderId,
        videoId,
        defaultCover: true,
        issues,
      };
    }
  }
  return submitted && (submitted.status !== rejectedStatus || submitted.reason) ?
    receipt(submitted, true, issues) : { status: '待核实', stage: 'posted', taskId, orderId, videoId };
}
