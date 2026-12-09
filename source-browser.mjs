import { sheets } from './config/workbook.mjs';
import { execFileSync } from 'node:child_process';
import { check, exactText, hasPath, openDetail, redMagicOrigin, redMagicListPath as listPath,
  redMagicDetailPath as detailPath, visible } from './browser.mjs';
import { findRecentMountedVideo, matchesVideoName, resolveVideo } from './.agents/skills/xingtu-prepare-video/scripts/source.mjs';
import { registrationName } from './registration.mjs';

const search = 'input[placeholder="搜索名称/成片ID/投放素材ID"]';
const copy = exactText('复制到剪映');
let clipboardReady = Promise.resolve();

function clipboard() {
  return execFileSync('/usr/bin/pbpaste', [], { encoding: 'utf8', timeout: 3000 }).trim();
}

async function copySourcePath(page) {
  const pending = clipboardReady.then(async () => {
    const previous = clipboard();
    await page.click(copy, { label: '复制红魔方成片路径' });
    const path = clipboard();
    return { previous, path };
  });
  clipboardReady = pending.catch(() => {});
  return pending;
}

async function mountedReceipt(videoId, title, path, evidence, uniqueId = false) {
  let sDrivePath = path;
  if (!sDrivePath) {
    const deadline = Date.now() + 30000;
    let lastError;
    do {
      try {
        const candidate = findRecentMountedVideo(videoId, title);
        resolveVideo(videoId, candidate);
        sDrivePath = candidate;
        break;
      } catch (error) {
        lastError = error;
        if (Date.now() >= deadline) break;
        await new Promise(resolve => setTimeout(resolve, Math.min(3000, deadline - Date.now())));
      }
    } while (Date.now() <= deadline);
    if (!sDrivePath) {
      throw new Error(`红魔方已核实成片 ${videoId}，等待 S 盘原片后仍待核对：${lastError.message}`, { cause: lastError });
    }
  }
  check(matchesVideoName(videoId, title, sDrivePath), 'S 盘文件名与红魔方核对的成片名称或 ID 不一致');
  resolveVideo(videoId, sDrivePath);
  return { videoId, sDrivePath, redMagicName: title, evidence, uniqueId };
}

// Capture proof before navigation, since a redirect can reset the search field.
export function matchingSourceResult({ search, videoId, title, detailPath }) {
  if (document.querySelector(search)?.value.trim() !== videoId) return false;
  const titles = [...document.querySelectorAll('body *')].filter(node =>
    node.getClientRects().length && node.innerText?.trim() === title &&
    ![...node.children].some(child => child.innerText?.trim() === title));
  if (titles.length !== 1) return false;
  const result = titles[0];
  for (let item = result, depth = 0; item && item !== document.body && depth < 5; item = item.parentElement, depth++) {
    const links = [...(item.matches('a[href]') ? [item] : []), ...item.querySelectorAll('a[href]')]
      .map(link => new URL(link.href, location.href))
      .filter(url => url.origin === location.origin && url.pathname === detailPath);
    if (links.length) return links.length === 1 && links[0].searchParams.get('videoId') === videoId;
    const ids = [...item.innerText.matchAll(/(?:成片\s*ID|\bID)\s*[:：]?\s*(\d+)/gi)];
    if (ids.length) return ids.length === 1 && ids[0][1] === videoId;
    if (item.matches('tr, [role="row"]')) {
      return [...item.querySelectorAll('td, [role="cell"]')].some(cell => cell.innerText.trim() === videoId);
    }
  }
  return false;
}

export async function verifyBrowserSource(task, record, options = {}) {
  try {
    return await readBrowserSource(task, record, options);
  } catch (error) {
    if (!/page p\d+ was closed/i.test(error.message)) throw error;
    return readBrowserSource(task, record, options);
  }
}

async function readBrowserSource(task, record, { sDrivePath }) {
  const { videoId, name } = record.identity;
  let title = registrationName(name);
  let uniqueEyeResult = false;
  const page = await openDetail(task, new URL(listPath, redMagicOrigin), tab => hasPath(tab.url, redMagicOrigin, detailPath));
  await page.waitForSelector(search, visible);
  await page.fill(search, videoId);
  await page.press(search, 'Enter');
  if (record.identity.sheetId === sheets.眼膜 && record.identity.category === '眼膜') {
    await page.waitForFunction(({ videoId }) => new URL(location.href).searchParams.get('keyWord') === videoId &&
      document.querySelectorAll('.materialName span').length > 0, { videoId }, { timeout: visible.timeout });
    const names = await page.evaluate(() => [...document.querySelectorAll('.materialName span')]
      .map(item => item.textContent.trim()).filter(Boolean));
    check(names.length === 1, '红魔方按成片 ID 搜索结果不唯一，暂停核对');
    title = names[0];
    uniqueEyeResult = true;
  }
  await page.waitForSelector(exactText(title), visible);
  const target = { search, videoId, title, detailPath };
  const listVerified = await page.evaluate(matchingSourceResult, target);
  await page.click(exactText(title), { label: '打开同名红魔方成片' });
  try {
    await page.waitForSelector(copy, visible);
    await page.waitForFunction(({ videoId, title }) => {
      const lines = document.body.innerText.split('\n').map(line => line.trim());
      return lines.includes(title) && new RegExp(`(?:^|\\n)ID\\s*[:：]\\s*${videoId}(?!\\d)`).test(document.body.innerText);
    }, { videoId, title }, { timeout: visible.timeout });
  } catch (error) {
    if (!hasPath(await page.url(), redMagicOrigin, listPath)) throw error;
    const verifiedList = listVerified || await page.evaluate(matchingSourceResult, target);
    check(verifiedList,
      '红魔方详情回跳，未核实唯一同名同 ID 的搜索结果');
    return mountedReceipt(videoId, title, sDrivePath, `红魔方按成片 ID ${videoId} 检索到唯一同名结果，并核对 S 盘原片`, uniqueEyeResult && verifiedList);
  }
  const detail = new URL(await page.url());
  check(detail.origin === redMagicOrigin && detail.pathname === detailPath && detail.searchParams.get('videoId') === videoId,
    '红魔方详情链接与本单成片 ID 不一致');
  if (!sDrivePath) {
    const { previous, path: copiedPath } = await copySourcePath(page);
    if (copiedPath !== previous && matchesVideoName(videoId, title, copiedPath)) {
      resolveVideo(videoId, copiedPath);
      return { videoId, copiedPath, redMagicName: title, uniqueId: uniqueEyeResult,
        evidence: `红魔方详情 ${detail.href} 与 S 盘文件同名同 ID` };
    }
    if (matchesVideoName(videoId, title, copiedPath)) sDrivePath = copiedPath;
  }
  return mountedReceipt(videoId, title, sDrivePath, `红魔方详情 ${detail.href} 与 S 盘文件同名同 ID`, uniqueEyeResult);
}
