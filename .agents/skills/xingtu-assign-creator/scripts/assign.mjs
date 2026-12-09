import { customerOrderSpaceFor, customerSpace, ensureCustomerSession, openOrderSpace } from '../../../../browser.mjs';
import { accountFor, defaultCategory } from '../../../../category.mjs';
const origin = 'https://www.xingtu.cn';
const detailPath = '/ad/creator/recruitment/detail/';
const listPath = '/ad/creator/user/task/management';
const openDispatch = 'loc=role:button[name="开启平台派单"]';
const closeDispatch = 'button[aria-label="close 开启平台派单"]';
const searchInput = 'input[placeholder="请输入达人昵称/达人星图ID检索达人"]';
const addTab = 'loc=role:tab[name="添加达人"]';
const invitedTab = 'loc=role:tab[name="已邀约达人"]';
const wait = { state: 'visible', timeout: 10000 };
const confirmButton = 'loc=role:button[name="确定"]';

function atPath(value, pathname) {
  const url = URL.parse(value);
  return url?.origin === origin && url.pathname === pathname;
}

async function panelSnapshot(page) {
  const pageSnapshot = await page.snapshot({ scope: 'full_page' });
  const ref = pageSnapshot.match(/dialog "开启平台派单[^"\n]*" \[ref=(\d+)\]/)?.[1];
  if (!ref) throw new Error('未找到平台派单面板');
  return page.snapshot({ scope: 'subtree', root: `@${ref}` });
}

function selectedCreators(snapshot) {
  const lines = snapshot.split('\n').map(line => line.trim());
  return lines.flatMap((line, index) => {
    if (line !== 'image' || !/^text "[\uE000-\uF8FF]"$/.test(lines[index + 2] ?? '')) return [];
    const name = lines[index + 1]?.match(/^text "(.+)"$/)?.[1];
    return name ? [name] : [];
  });
}

function readChoice({ dialogClose, label }) {
  const panel = document.querySelector(dialogClose)?.closest('[role="dialog"], dialog');
  const options = [...(panel?.querySelectorAll('input[type="checkbox"], input[type="radio"]') ?? [])];
  const matches = options.filter(input => {
    const wrapper = input.closest('label') ?? input.parentElement;
    return wrapper?.innerText.trim() === label;
  });
  return matches.length === 1 ? matches[0].checked : null;
}

async function choose(page, label) {
  const args = { dialogClose: closeDispatch, label };
  const checked = await page.evaluate(readChoice, args);
  if (checked === null) throw new Error(`无法定位派单选项「${label}」`);
  if (!checked) await page.click(`text=${JSON.stringify(label)}`, { label: `选择${label}` });
  await page.waitForFunction(readChoice, args, { timeout: wait.timeout });
}

async function findInvitation(page, creator) {
  await page.click(invitedTab, { label: '查看已邀约达人' });
  await page.waitForSelector('text="邀约时间"', wait);
  await page.waitForFunction(({ dialogClose, creator }) => {
    const panel = document.querySelector(dialogClose)?.closest('[role="dialog"], dialog');
    const text = panel?.innerText ?? '';
    const loader = [...(panel?.querySelectorAll('[aria-busy="true"], .xt-loading-mask') ?? [])]
      .some(node => node.getClientRects().length > 0);
    if (loader || /加载中/.test(text)) return false;
    return text.includes(creator) || /(?:^|\n)\s*\d{8,}\s*(?:\n|$)|暂无|没有.*邀约|共\s*0\s*条/.test(text);
  }, { dialogClose: closeDispatch, creator }, { timeout: wait.timeout });
  return page.evaluate(({ dialogClose, creator }) => {
    const panel = document.querySelector(dialogClose)?.closest('[role="dialog"], dialog');
    return (panel?.innerText ?? '').split('\n').some(line => line.trim() === creator);
  }, { dialogClose: closeDispatch, creator });
}

async function prepare(page, { taskId, expectedTitle, creator, creatorId, submit, verifyOnly, freshTask = false, beforeCommit, withWrite = run => run() }) {
  const targetPath = detailPath + taskId;
  await page.waitForFunction(id => new RegExp(`任务ID\\s*[：:]?\\s*${id}(?!\\d)`).test(document.body.innerText), taskId, { timeout: wait.timeout });
  const details = await page.snapshot({ scope: 'full_page' });
  const title = details.match(/^[ \t]+heading(?: \[[^\n]*\])?\n[ \t]+text "([^\n]+)"\n[ \t]+container\n[ \t]+container\n[ \t]+text "任务ID"/m)?.[1];
  const url = await page.url();
  if (!title || !atPath(url, targetPath) || expectedTitle && expectedTitle !== title) {
    throw new Error('星图详情的任务 ID 或标题与本次指派不一致');
  }
  const result = { taskId, title, creator, url };

  if (!details.includes('dialog "开启平台派单')) {
    await page.waitForFunction(() => /报名日期[\s\S]{0,100}\d{4}-\d{2}-\d{2}/.test(document.body.innerText) &&
      [...document.querySelectorAll('button')].some(b => b.innerText.trim() === '开启平台派单' && !b.disabled), undefined, { timeout: 30000 });
    await page.click(openDispatch, { label: '打开平台派单' });
  }
  await page.waitForSelector(closeDispatch, wait);
  let panel = await panelSnapshot(page);
  if (panel.includes('已过达人招募时间，不支持添加达人')) {
    await page.click(closeDispatch, { label: '关闭待加载派单面板' });
    await page.reload();
    await page.waitForFunction(() => /报名日期[\s\S]{0,100}\d{4}-\d{2}-\d{2}/.test(document.body.innerText) &&
      [...document.querySelectorAll('button')].some(b => b.innerText.trim() === '开启平台派单' && !b.disabled), undefined, { timeout: 30000 });
    await page.click(openDispatch, { label: '重新打开派单面板' });
    await page.waitForSelector(closeDispatch, wait);
    panel = await panelSnapshot(page);
    if (panel.includes('已过达人招募时间，不支持添加达人')) throw new Error('平台提示已过达人招募时间，不支持添加达人');
  }
  const current = selectedCreators(panel);
  if (current.some(name => name !== creator)) throw new Error('派单面板已有其他达人，请先核对当前选择');
  let switchedTab = false;
  if (submit || (!current.length && !freshTask) || verifyOnly) {
    if (await findInvitation(page, creator)) {
      return { ...result, outcome: 'already-invited', status: '已邀约' };
    }
    if (verifyOnly) return { ...result, outcome: 'unverified', status: '待核实' };
    await page.click(addTab, { label: '打开添加达人' });
    switchedTab = true;
  }
  await choose(page, '邀约达人');
  await choose(page, '搜索达人');
  await page.waitForSelector(searchInput, wait);

  const selected = switchedTab ? selectedCreators(await panelSnapshot(page)) : current;
  if (!selected.length) {
    let candidate = false;
    for (let searchAttempt = 0; searchAttempt < 2 && !candidate; searchAttempt++) {
      if (searchAttempt > 0) await page.fill(searchInput, '');
      await page.fill(searchInput, searchAttempt > 0 && creatorId ? creatorId : creator);
      await page.waitForFunction(({ creator, creatorId }) => [...document.querySelectorAll('[role="tooltip"] section.author-item')].some(item =>
        item.getClientRects().length && item.querySelector('p.name')?.innerText.trim() === creator &&
        String(item.parentElement?.__vue__?.$props?.value ?? '') === creatorId), { creator, creatorId }, { timeout: wait.timeout });
      candidate = await page.evaluate(({ creator, creatorId }) => {
        const items = [...document.querySelectorAll('[role="tooltip"] section.author-item')].filter(item =>
          item.getClientRects().length && item.querySelector('p.name')?.innerText.trim() === creator &&
          String(item.parentElement?.__vue__?.$props?.value ?? '') === creatorId);
        if (!items.length) return false;
        const distinctIds = new Set(items.map(item => String(item.parentElement?.__vue__?.$props?.value ?? '')));
        if (distinctIds.size !== 1) return false;
        items[0].click();
        return true;
      }, { creator, creatorId });
    }
    if (!candidate) throw new Error('达人搜索结果无法唯一核对姓名和星图ID');
    await page.waitForFunction(({ creator, creatorId }) => {
      const forms = [...document.querySelectorAll('.invite-author-by-search form')].filter(form => form.getClientRects().length);
      const list = forms.length === 1 && forms[0].__vue__?.model?.selectedAuthorList;
      return list?.length === 1 && list[0].nick_name === creator && String(list[0].author_id) === creatorId;
    }, { creator, creatorId }, { timeout: wait.timeout });
    panel = await panelSnapshot(page);
  }
  const ready = selectedCreators(panel);
  const confirm = panel.includes(confirmButton.slice(4));
  const selectedIdentity = await page.evaluate(({ creator, creatorId }) => {
    const forms = [...document.querySelectorAll('.invite-author-by-search form')].filter(form => form.getClientRects().length);
    const selected = forms.length === 1 ? forms[0].__vue__?.model?.selectedAuthorList : null;
    return Array.isArray(selected) && selected.length === 1 && selected[0].nick_name === creator &&
      String(selected[0].author_id) === creatorId;
  }, { creator, creatorId });
  if (!atPath(await page.url(), targetPath) || ready.length !== 1 || ready[0] !== creator || !selectedIdentity || !confirm) {
    throw new Error('指派面板未回读到唯一目标达人和「确定」按钮');
  }
  if (!submit) return { ...result, outcome: 'prepared', status: '待确定' };
  await withWrite(async () => {
    if (!atPath(await page.url(), targetPath)) throw new Error('邀约提交前页面已离开本单');
    await beforeCommit();
    await page.click(confirmButton, { label: '提交目标达人邀约' });
    await page.waitForSelector('text="邀请成功"', wait);
  });
  await page.click(openDispatch, { label: '打开邀约回执' });
  await page.waitForSelector(closeDispatch, wait);
  if (!await findInvitation(page, creator)) throw new Error('邀约已提交，目标达人尚未在已邀约名单读回');
  return { ...result, outcome: 'invited', status: '已邀约' };
}

export async function prepareWithInvitationRecovery(page, options, run = prepare) {
  let submitted = options.verifyOnly;
  const beforeCommit = async () => {
    await options.beforeCommit();
    submitted = true;
  };
  try {
    return await run(page, { ...options, beforeCommit });
  } catch (error) {
    if (!/waitFor(?:Function|Selector|URL) timed out|EGO_PAGE_UNRESPONSIVE|邀约已提交，目标达人尚未在已邀约名单读回/.test(error.message)) throw error;
    await page.reload();
    const verified = await run(page, { ...options, submit: false, verifyOnly: true });
    if (verified.status === '已邀约' || submitted) return verified;
    // Only a pre-submit timeout with a readable negative result is eligible for one retry.
    if (verified.outcome !== 'unverified') return verified;
    return run(page, { ...options, beforeCommit });
  }
}

export async function prepareCreatorAssignment({ taskId, expectedTitle, creator, category = defaultCategory,
  submit = false, verifyOnly = false, freshTask = false, beforeCommit, withWrite } = {}, managedTask) {
  if (typeof taskId !== 'string' || !/^\d+$/.test(taskId)) throw new Error('请传入字符串形式的星图任务 ID');
  const account = accountFor({ category });
  creator ??= account.creator;
  const creatorId = account.creatorId;
  if (typeof creator !== 'string' || !creator.trim()) throw new Error('请传入达人全名');
  if (expectedTitle !== undefined && (typeof expectedTitle !== 'string' || !expectedTitle.trim())) {
    throw new Error('请传入完整的星图任务标题');
  }
  if (submit && typeof beforeCommit !== 'function') throw new Error('提交邀约前须传入本轮已授权的回执登记入口');
  const ephemeralName = customerOrderSpaceFor({ identity: { category }, taskId });
  const task = managedTask ?? await openOrderSpace(ephemeralName, customerSpace, { create: true });

  try {
    const tabs = await task.tabs();
    const path = detailPath + taskId;
    const detail = tabs.find(tab => atPath(tab.url, path));
    const tab = detail ?? tabs.find(item => atPath(item.url, listPath) || item.url === 'about:blank');
    const page = !tab ? await task.newPage() : tab.label ? task.page(tab.label) : await task.adopt(tab.page);
    if (!detail) await page.goto(origin + path);
    else if (submit || verifyOnly) await page.reload();
    await ensureCustomerSession(page, origin + path);
    return await prepareWithInvitationRecovery(page, { taskId, expectedTitle, creator: creator.trim(), creatorId, submit, verifyOnly, freshTask, beforeCommit, withWrite });
  } finally {
    if (!managedTask) await task.handOff();
  }
}
