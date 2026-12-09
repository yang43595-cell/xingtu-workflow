import { statSync } from 'node:fs';
import { setTimeout as pause } from 'node:timers/promises';
import {
  button, check, exactText, openCreatorTask, openOrderSpace, orderPages, snapshot, visible,
} from '../../../../browser.mjs';
import { openUpload, waitForPreview } from '../../../../creator-post.mjs';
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

function checkedCoverPreviews(contents) {
  const start = contents.indexOf('text "设置封面"');
  const end = contents.indexOf('text "作品描述"');
  if (start < 0 || end < start) return null;
  const previews = contents.slice(start, end);
  if (previews.includes('text "选择封面"')) return null;
  if (!/\bimage\b[\s\S]{0,220}text "竖封面3:4"[\s\S]{0,420}\bimage\b[\s\S]{0,260}text "横封面4:3"/.test(previews)) return null;
  return previews.includes('封面不佳') ? ['平台提示封面不佳'] : [];
}

function coverStep(contents) {
  if (contents.includes('text "横封面预览（4:3）"') && contents.includes(button('完成'))) return 'horizontal';
  if (contents.includes('text "竖封面预览（3:4）"') && contents.includes(button('设置横封面'))) return 'vertical';
  return null;
}

async function saveDefaultCover(page) {
  const before = await snapshot(page);
  const step = coverStep(before);
  const existing = checkedCoverPreviews(before);
  if (existing && !step) return existing;
  if (!step) {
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
  const deadline = Date.now() + 6000;
  do {
    const confirmed = checkedCoverPreviews(await snapshot(page));
    if (confirmed) return confirmed;
    await pause(300);
  } while (Date.now() < deadline);
  throw new Error('保存后未核实竖、横两张封面预览');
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

async function waitForDouyinPublishAccepted(page, timeout = 12000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    try {
      const url = URL.parse(await page.url());
      if (!url || url.pathname !== editorPath) return true;
      const accepted = await page.evaluate(() => {
        const text = document.body?.innerText ?? '';
        if (/发布成功|投稿成功|作品提交成功/.test(text)) return true;
        const buttons = [...document.querySelectorAll('button')]
          .filter(b => b.innerText.trim() === '发布' && b.getClientRects().length > 0);
        return buttons.length === 0;
      });
      if (accepted) return true;
    } catch {
      return true;
    }
    await pause(250);
  }
  return false;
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
  if (!response?.ok) return [];
  const parsed = JSON.parse(response.body);
  return parsed?.aweme_list ?? [];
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

    const beforeWorks = await fetchStarWorkList(page, 15).catch(() => []);
    const beforeAwemeIds = new Set(
      beforeWorks.map(item => item?.status?.aweme_id ?? (item?.item_id ? String(item.item_id) : null)).filter(Boolean),
    );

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

    const publishStartedSec = Math.floor(Date.now() / 1000);
    await page.click(publishButton, { label: '发布该单抖音作品' });
    const accepted = await waitForDouyinPublishAccepted(page, 12000);
    check(accepted, '点击「发布」后页面仍停留在编辑态，请核对是否有平台弹窗拦截');

    let matchedWork = null;
    for (let attempt = 0; attempt < 5; attempt++) {
      await pause(attempt === 0 ? 2500 : 1800);
      const afterWorks = await fetchStarWorkList(page, 12).catch(() => []);
      matchedWork = afterWorks.find(item => {
        const id = item?.status?.aweme_id ?? (item?.item_id ? String(item.item_id) : null);
        if (!id) return false;
        const isNewId = !beforeAwemeIds.has(id);
        const recentEnough = Number(item?.create_time ?? 0) >= publishStartedSec - 15;
        const captionMatches = normalizeText(item?.desc) === normalizeText(editor.caption);
        return (isNewId && captionMatches) || (isNewId && recentEnough) || (recentEnough && captionMatches);
      });
      if (matchedWork) break;
    }

    const awemeId = matchedWork?.status?.aweme_id ?? (matchedWork?.item_id ? String(matchedWork.item_id) : null);
    const createTime = Number(matchedWork?.create_time ?? publishStartedSec);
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
    // Preserve page on login prompt or unexpected error so user/agent can inspect, per ego-browser guide.
    await task.handOff().catch(() => {});
    throw error;
  }
}
