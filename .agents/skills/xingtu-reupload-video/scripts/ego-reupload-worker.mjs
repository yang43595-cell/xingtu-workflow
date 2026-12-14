import { statSync } from 'node:fs';
import { setTimeout as pause } from 'node:timers/promises';
import {
  button, check, exactText, openCreatorTask, openOrderSpace, orderPages, snapshot, visible,
} from '../../../../browser.mjs';
import { observeCreatorWorks, openUpload, rejectedWorkStatus, saveDefaultCover, waitForPreview } from '../../../../creator-post.mjs';
import {
  matchesCaption, prepareVerifiedEditor, readEditor, verifyEditorContext,
} from '../../xingtu-prepare-video/scripts/editor.mjs';

const douyinOrigin = 'https://creator.douyin.com';
const uploadPath = '/creator-micro/content/upload';
const editorPath = '/creator-micro/content/post/video';
const uploadInput = 'input[type="file"]';
const publishButton = button('发布');
const uploadFailureEvidence = '同单抖音页面明确显示「上传失败，重新上传」';

function uploadState(previewOnly) {
  const lines = (document.body?.innerText ?? '').split('\n').map(line => line.trim());
  if (lines.some(line => /^上传失败[，,]\s*重新上传$/.test(line))) return 'failed';
  if (lines.some(line => /^(?:视频)?上传中|^正在上传/.test(line))) return false;
  const video = document.querySelector('video');
  if (previewOnly) return Boolean(video && Number.isFinite(video.duration) && video.duration > 0 && video.videoWidth > 0);
  if (lines.some(line => /^(?:视频)?(?:上传完成|上传成功|转码中)[！!。… .]*$/.test(line))) return true;
  return Boolean(video && /^https?:/.test(video.currentSrc) && video.readyState >= 1);
}

function publishEnabled() {
  const controls = [...document.querySelectorAll('button')]
    .filter(item => item.innerText.trim() === '发布' && item.getClientRects().length > 0);
  return controls.length === 1 && !controls[0].disabled && controls[0].getAttribute('aria-disabled') !== 'true';
}

async function setDeclaration(page, declaration) {
  const label = declaration === 'ai' ? '内容由AI生成' : '无需添加自主声明';
  const contents = await snapshot(page);
  const current = contents.match(/text "自主声明"[\s\S]{0,370}?text "(请选择自主声明|内容由AI生成|无需添加自主声明)"/)?.[1];
  if (current === label || (current === '请选择自主声明' && declaration === 'none')) return label;
  check(current, '未识别抖音编辑页的自主声明字段');
  await page.click(exactText(current), { label: '打开作品自主声明' });
  await page.waitForSelector(exactText(label), visible);
  await page.click(exactText(label), { label: '按飞书登记设置声明' });
  await page.click(button('确定'), { label: '保存作品自主声明' });
  const final = await snapshot(page);
  check(
    final.includes(`text "${label}"`) || (declaration === 'none' && final.includes('text "请选择自主声明"')),
    '自主声明未回读到本单指定值',
  );
  return label;
}

function formatBeijingTime(epochSeconds) {
  const parts = new Intl.DateTimeFormat('sv-SE', {
    timeZone: 'Asia/Shanghai',
    year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', second: '2-digit',
    hour12: false,
  }).formatToParts(new Date(epochSeconds * 1000));
  const map = Object.fromEntries(parts.map(p => [p.type, p.value]));
  return `${map.year}-${map.month}-${map.day} ${map.hour}:${map.minute}:${map.second}`;
}

function normalizeText(value) {
  return (value ?? '').replace(/\s+/g, '');
}

async function fetchDouyinCreatorUser(page) {
  const response = await page.fetch('/web/api/media/user/info/', { method: 'GET', timeout: 8000 });
  if (!response?.ok) return null;
  const parsed = JSON.parse(response.body);
  if (parsed?.status_code !== 0 || !parsed.user) return null;
  return parsed.user;
}

async function fetchStarWorkList(page, count = 15) {
  const response = await page.fetch(
    `/janus/douyin/creator/pc/work_list?status=0&count=${count}&max_cursor=0&scene=star_atlas`,
    { method: 'GET', timeout: 8000 },
  );
  check(response?.ok, '抖音作品列表读取失败');
  const parsed = JSON.parse(response.body);
  check(parsed?.status_code === 0 || Array.isArray(parsed?.aweme_list), '抖音作品列表回执异常');
  return parsed.aweme_list ?? [];
}

function workId(item) {
  return String(item?.status?.aweme_id ?? item?.item_id ?? '');
}

function readPublishNotice() {
  const fulfillment = (document.body?.innerText ?? '').split('\n')
    .map(line => line.trim()).find(line => /^履约状态异常(?:$|[：:。\s])/.test(line));
  if (fulfillment) return fulfillment.slice(0, 95);
  const notices = [...document.querySelectorAll('[role="alert"], [role="dialog"], [class*="Toast"], [class*="toast"]')]
    .filter(node => node.getClientRects().length > 0)
    .flatMap(node => (node.innerText ?? '').split('\n').map(line => line.trim()));
  return notices.find(line =>
    /发布失败|投稿失败|投稿次数.*上限|发布作品数.*上限|发布频繁|重复投稿|请.*(?:确认|勾选|选择|完成).*后.*发布/.test(line)
  )?.slice(0, 95) ?? null;
}

export async function verifyReuploadSubmission(page, { previousIds, startedAt, caption },
  { readWorks = fetchStarWorkList, wait = pause, validateWork = async () => true } = {}) {
  let notice = null;
  for (let attempt = 0; attempt < 8; attempt++) {
    const [works, currentNotice] = await Promise.all([
      readWorks(page, 15).catch(() => []),
      page.evaluate(readPublishNotice).catch(() => null),
    ]);
    notice = currentNotice || notice;
    const matches = works.filter(item => {
      const id = workId(item);
      return id && !previousIds.has(id) && Number(item?.create_time ?? 0) >= startedAt - 2 &&
        normalizeText(item?.desc) === normalizeText(caption);
    });
    if (matches.length === 1 && await validateWork(matches[0])) return matches[0];
    check(matches.length < 2, '发布后出现多条同文案的新作品，原单投稿回执待核对');
    if (attempt < 7) await wait(1700);
  }
  if (notice) throw new Error(`抖音投稿提示：${notice}（未核实本次新作品）`);
  throw new Error('点击「发布」后未核实到本次新作品，请核对原单；不要重复点击发布');
}

function extractEditorTaskTitle(contents) {
  for (const line of contents.split('\n')) {
    const matched = line.match(/(?:^|")\s*任务\s*[:：]\s*([^"]+)(?:"|$)/);
    if (matched?.[1]?.trim()) return matched[1].trim();
  }
  return null;
}

async function resolveUploadViaXingtu(pages, { taskId, expectedTaskTitle, creator, expectedOrderId }) {
  let detail;
  try {
    detail = await openCreatorTask(pages, taskId, expectedTaskTitle, creator, 12000);
  } catch (error) {
    throw new Error(
      `需要从巨量星图达人端重新进入投稿页，但星图页面未就绪或登录已过期（请检查 Ego Lite 达人空间星图登录）：${error.message}`,
      { cause: error },
    );
  }
  const resolvedTitle = expectedTaskTitle || await detail.evaluate(() => {
    const lines = (document.body?.innerText ?? '').split('\n').map(l => l.trim()).filter(Boolean);
    const idx = lines.findIndex(l => /^任务ID\s*[：:]/.test(l));
    return idx > 0 ? lines[idx - 1] : null;
  });
  check(resolvedTitle, `未能从星图任务 ${taskId} 详情页读取任务名称`);
  const opened = await openUpload(pages, detail, taskId, resolvedTitle, creator, { expectedOrder: expectedOrderId });
  return { page: opened.page, orderId: opened.orderId, taskTitle: resolvedTitle };
}

const reuploadInProgress = /^(?:平台审核中|视频审核中|作品审核中|审核中|待审核|审核中，请稍候|客户确认中|待客户审核|视频待发布|待视频发布)$/;
const normalizedCaption = value => value?.replace(/\s+/g, '');

export function classifyReuploadEligibility(works, { caption, time, orderId, itemId, canSubmit }) {
  const compatible = works?.filter(work => !work.orderIds?.some(id => id !== orderId));
  if (!compatible) return { state: 'unknown' };
  if (!compatible.length) {
    return { state: !works.length && !itemId && !time && canSubmit ? 'allowed' : 'unknown' };
  }
  const bound = compatible.filter(work => (time && caption && work.time === time &&
    normalizedCaption(work.caption) === normalizedCaption(caption)) ||
    (!time && orderId && work.orderIds?.includes(orderId)));
  if (bound.length !== 1 || !bound[0].time) return { state: 'unknown' };
  const [latest] = bound;
  // Newer cards may be manual uploads. Never claim them as this order's receipt.
  if (compatible.some(work => work.time && work.time > latest.time)) {
    return { state: 'unknown', newerWork: true };
  }
  if (compatible.some(work => work !== latest && (!work.time || work.time >= latest.time))) return { state: 'unknown' };
  const observed = { status: latest.status, time: latest.time, itemId };
  if (reuploadInProgress.test(latest.status ?? '')) return { state: 'pending', ...observed };
  if (!rejectedWorkStatus.test(latest.status ?? '') &&
      !/^(?:审核通过|已发布|已完成发布|结果公示中|已完成|已结束|已结算|已删除)$/.test(latest.status ?? '')) {
    return { state: 'unknown', ...observed };
  }
  return { state: canSubmit ? 'allowed' : 'blocked', ...observed };
}

export async function inspectReuploadEligibility({ spaceName, parentSpace, taskId, taskTitle, creator, proof }) {
  const space = await openOrderSpace(spaceName, parentSpace, { create: true });
  try {
    const task = orderPages(space);
    const detail = await openCreatorTask(task, taskId, taskTitle, creator, 8000);
    const works = await observeCreatorWorks(detail, 6000);
    const canSubmit = await detail.evaluate(() => [...document.querySelectorAll('button, a, [role="button"]')]
      .some(node => /^(立即投稿|重新投稿|重新发布)$/.test(node.innerText?.trim() ?? '') &&
        node.getClientRects().length > 0 && !node.disabled && node.getAttribute('aria-disabled') !== 'true' &&
        !node.classList.contains('is-disabled')));
    return classifyReuploadEligibility(works, { ...proof, canSubmit });
  } finally {
    await space.finish({ keep: [] });
  }
}

async function selectAndAwaitVideo(page, { sourcePath, sourceBytes, sourceMtimeMs, orderId }) {
  const previewTimeout = sourceBytes >= 200 * 1024 * 1024 ? 300_000 : 150_000;
  let retried = false;
  for (;;) {
    try {
      await page.waitForSelector(uploadInput, { state: 'attached', timeout: visible.timeout });
      const currentUrl = URL.parse(await page.url());
      check(
        currentUrl?.origin === douyinOrigin &&
        [uploadPath, editorPath].includes(currentUrl.pathname) &&
        currentUrl.searchParams.get('order_id') === orderId,
        `上传前页面订单参数异常：${await page.url()}`,
      );
      await page.setInputFiles(uploadInput, [sourcePath]);
      const selectedStat = statSync(sourcePath);
      check(
        selectedStat.size === sourceBytes && selectedStat.mtimeMs === sourceMtimeMs,
        '选择文件期间本地暂存原片发生变化，已中止本次上传',
      );
      if (retried) {
        await page.waitForFunction(
          () => !document.body?.innerText.split('\n').some(line => /^上传失败[，,]\s*重新上传$/.test(line.trim())),
          undefined,
          { timeout: visible.timeout },
        );
      }

      // Fast check within 12s to ensure Douyin accepted the file selection and transitioned to the editor or started progress.
      const transitionDeadline = Date.now() + 12_000;
      let transitioned = false;
      while (Date.now() < transitionDeadline) {
        const nowUrl = URL.parse(await page.url());
        if (nowUrl?.pathname === editorPath) {
          transitioned = true;
          break;
        }
        const diag = await page.evaluate(() => {
          const text = document.body?.innerText ?? '';
          const toast = [...document.querySelectorAll('[class*="toast"], [class*="notice"], [role="alert"]')]
            .map(n => n.innerText?.trim()).filter(Boolean).join('；');
          const progressing = /上传中|正在上传|\d+%/.test(text) || Boolean(document.querySelector('video'));
          return { toast, progressing };
        });
        if (diag.progressing) {
          transitioned = true;
          break;
        }
        if (diag.toast && /无法|失败|已提交|已完成|关闭|不存在|上限|不支持/.test(diag.toast)) {
          throw new Error(`抖音拒绝了订单 ${orderId} 的文件上传：${diag.toast}`);
        }
        await pause(400);
      }
      check(transitioned, `抖音上传页在选片后未进入编辑页（当前 URL：${await page.url()}）`);

      const uploaded = await waitForPreview(page, previewTimeout, 1500, uploadState, false);
      check(uploaded, '视频上传未在时限内完成');
      const previewed = await waitForPreview(page, 120_000, 1500, uploadState, true);
      check(previewed, '视频预览尺寸与时长未在时限内就绪');
      return;
    } catch (error) {
      if (error.code !== 'XINGTU_UPLOAD_FAILED' || retried) throw error;
      retried = true;
    }
  }
}

export async function runBrowserReupload(payload) {
  const {
    spaceName, parentSpace, taskId, expectedTaskTitle, initialOrderId,
    videoId, creator, category, sheetCopy, explicitCaption, declaration,
    sourcePath, sourceBytes, sourceMtimeMs, prepareOnly = false, fromXingtu = false,
  } = payload;

  // Dedicated space prefix ('重传投稿-') prevents background xingtu-sheet-runtime from reclaiming the space mid-upload.
  const task = await openOrderSpace(spaceName, parentSpace, { create: true });
  let keepOpenForUser = false;
  let fulfillmentBlocked = false;
  let publishAttempted = false;
  try {
    const pages = orderPages(task);
    let page;
    let orderId = initialOrderId;
    let taskTitle = expectedTaskTitle;

    if (!orderId || fromXingtu) {
      keepOpenForUser = true;
      ({ page, orderId, taskTitle } = await resolveUploadViaXingtu(pages, {
        taskId, expectedTaskTitle: taskTitle, creator, expectedOrderId: orderId || undefined,
      }));
      keepOpenForUser = false;
    } else {
      const existingPages = await task.pages();
      page = existingPages[0] ?? await pages.newPage();
      await page.goto(`${douyinOrigin}${uploadPath}?order_id=${orderId}`);
    }

    await page.waitForLoadState();
    const currentUrl = await page.url();
    if (/login|passport/i.test(currentUrl)) {
      keepOpenForUser = true;
      throw new Error(`抖音创作者中心登录已失效（当前跳转 ${currentUrl}），请在 Ego Lite「${parentSpace}」空间重新登录「${creator}」`);
    }

    const user = await fetchDouyinCreatorUser(page);
    if (!user) {
      keepOpenForUser = true;
      throw new Error(`无法读取抖音创作者中心登录态，请在 Ego Lite「${parentSpace}」空间确认已登录「${creator}」`);
    }
    if (user.nickname?.trim() !== creator) {
      keepOpenForUser = true;
      throw new Error(`抖音当前登录账号为「${user.nickname}」，与目标品类达人「${creator}」不一致`);
    }

    await selectAndAwaitVideo(page, { sourcePath, sourceBytes, sourceMtimeMs, orderId });

    let editorSnap = await snapshot(page);
    if (!editorSnap.includes('星图任务') && !fromXingtu) {
      // Order ID may have been superseded on Xingtu after rejection; try re-entering from Xingtu task detail.
      keepOpenForUser = true;
      const reopened = await resolveUploadViaXingtu(pages, {
        taskId, expectedTaskTitle: taskTitle, creator, expectedOrderId: undefined,
      });
      keepOpenForUser = false;
      page = reopened.page;
      orderId = reopened.orderId;
      taskTitle = reopened.taskTitle;
      await selectAndAwaitVideo(page, { sourcePath, sourceBytes, sourceMtimeMs, orderId });
      editorSnap = await snapshot(page);
    }

    check(
      editorSnap.includes('星图任务'),
      `抖音编辑页未绑定星图任务卡片（order_id=${orderId}），为防误发普通日常作品已中止发布，请先在星图达人端核实该单是否允许重传`,
    );

    if (!taskTitle) {
      taskTitle = extractEditorTaskTitle(editorSnap);
      check(taskTitle, `未能从抖音编辑页星图卡片识别任务名称（order_id=${orderId}）`);
    }
    await verifyEditorContext(page, { taskTitle, orderId, creator });
    const initialNotice = await page.evaluate(readPublishNotice);
    fulfillmentBlocked = Boolean(initialNotice?.startsWith('履约状态异常'));
    check(!fulfillmentBlocked, '抖音星图任务卡提示「履约状态异常」，原订单暂不可重传');

    const editor = await prepareVerifiedEditor(page, {
      taskTitle, orderId, creator, category,
      sheetCopy, caption: explicitCaption, contextVerified: true,
    });

    const coverIssues = await saveDefaultCover(page);
    const declarationLabel = await setDeclaration(page, declaration);
    await page.waitForFunction(publishEnabled, undefined, { timeout: visible.timeout });
    check(matchesCaption(await readEditor(page), editor.caption), '投稿前二次校验未确认空白标题、作品简介及已生效话题');

    if (prepareOnly) {
      await task.handOff();
      return {
        outcome: 'prepared',
        spaceId: task.spaceId,
        spaceName,
        taskId,
        taskTitle,
        orderId,
        videoId,
        creator,
        declaration,
        declarationLabel,
        defaultCover: true,
        coverIssues,
        editor,
      };
    }

    const previousIds = new Set((await fetchStarWorkList(page, 15)).map(workId).filter(Boolean));
    const finalNotice = await page.evaluate(readPublishNotice);
    fulfillmentBlocked = Boolean(finalNotice?.startsWith('履约状态异常'));
    check(!fulfillmentBlocked, '抖音星图任务卡提示「履约状态异常」，原订单暂不可重传');
    const startedAt = Math.floor(Date.now() / 1000);
    let clickError;
    try {
      publishAttempted = true;
      await page.click(publishButton, { label: '发布该单抖音作品' });
    } catch (error) {
      if (/control of this task space is with the user|task is under user control|正由用户控制/i.test(error.message)) throw error;
      clickError = error;
    }
    let detail;
    const validateWork = async work => {
      const url = URL.parse(await page.url().catch(() => ''));
      if (!clickError && url?.origin === douyinOrigin && url.pathname !== editorPath) return true;
      // When the editor stays open, the account-level list alone cannot distinguish concurrent orders.
      detail ??= await openCreatorTask(pages, taskId, taskTitle, creator, 8000).catch(() => null);
      if (!detail) return false;
      const publishedAt = formatBeijingTime(Number(work.create_time));
      const confirmed = await observeCreatorWorks(detail, 4000).catch(() => null);
      const matching = (confirmed ?? []).filter(card => card.time === publishedAt &&
        normalizeText(card.caption) === normalizeText(editor.caption) &&
        (!card.orderIds?.length || card.orderIds.every(id => id === orderId)));
      return matching.length === 1;
    };
    const matchedWork = await verifyReuploadSubmission(page, { previousIds, startedAt, caption: editor.caption },
      { validateWork }).catch(error => {
        if (clickError) throw new Error(`${error.message}（发布按钮响应：${clickError.message.split('\n')[0]}）`, { cause: clickError });
        throw error;
      });
    const awemeId = workId(matchedWork);
    const createTime = Number(matchedWork.create_time ?? startedAt);
    const publishedAt = formatBeijingTime(createTime);
    const isStar = Boolean(matchedWork?.star_atlas_info);

    await task.finish({ keep: [] });

    return {
      outcome: 'published',
      taskId,
      taskTitle,
      orderId,
      videoId,
      creator,
      declaration,
      declarationLabel,
      defaultCover: true,
      coverIssues,
      editor,
      publishedWork: {
        awemeId,
        createTime,
        publishedAt,
        isStar,
        statusValue: matchedWork?.status_value ?? null,
        inReviewing: matchedWork?.status?.in_reviewing ?? null,
        reviewDesc: matchedWork?.review_struct?.status_desc ?? null,
      },
    };
  } catch (error) {
    // A confirmed platform block before clicking publish requires no browser action.
    // Preserve other failures, including uncertain submission results, for inspection.
    if (payload.autoRetry && !publishAttempted && !keepOpenForUser && !fulfillmentBlocked &&
        !/登录|滑块|验证码|用户控制|under user control|control of this task space/i.test(error.message) &&
        /timed out|timeout|was closed|wasn't found|封面预览|上传失败|预览未就绪|网络异常/i.test(error.message)) {
      await task.finish({ keep: [] });
      return { outcome: 'retry-before-publish', message: error.message };
    }
    if (fulfillmentBlocked) await task.finish({ keep: [] }).catch(() => {});
    else await task.handOff().catch(() => {});
    throw error;
  }
}
