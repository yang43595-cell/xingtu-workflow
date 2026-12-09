import { accountFor } from './category.mjs';
import { button, check, customerDetailPath, draftFingerprint, exactText, hasPath, managedPage,
  openCreatorTask, openDetail, readCustomerTask, recoverTabs, snapshot, taskListPath, visible, xingtuOrigin } from './browser.mjs';
import { fillQianchuanAccounts, prepareTaskForm, verifyQianchuanAccounts } from './task-form.mjs';

const listSearch = 'input[placeholder="请输入任务ID/名称"]';
const publishSuccessPath = '/ad/creator/publish-reconstruct/success';
const budgetSelector = 'input[placeholder="请输入本次预算金额，仅支持输入整数"]';
const orderFilter = '只看未下单的达人';
const creatorSearch = 'input[placeholder="点击输入星图ID"]';

function readSearchResults(title) {
  if (document.querySelector('input[placeholder="请输入任务ID/名称"]')?.value.trim() !== title) return null;
  const text = document.body.innerText;
  const total = text.match(/共\s*(\d+)\s*条/);
  const rows = [...text.matchAll(/^([^\n]+)\n\s*任务ID\s*[：:]\s*(\d+)\s*$/gm)];
  if (total?.[1] === '0' && text.includes('暂无任务')) return { ids: [] };
  if (!total || !rows.length || Number(total[1]) !== rows.length || rows.some(row => !row[1].trim().includes(title))) return null;
  return { ids: rows.filter(row => row[1].trim() === title).map(row => row[2]) };
}

function customerUrl(taskId) {
  return new URL(customerDetailPath + taskId, xingtuOrigin);
}

async function findPublishedTask(task, title, knownId, lookup, verifyAccount = false) {
  if (!knownId) {
    const list = !lookup && (await task.tabs()).find(tab => hasPath(tab.url, xingtuOrigin, taskListPath));
    const page = lookup ?? (list ? await managedPage(task, list) : await task.newPage());
    try {
      await page.goto(xingtuOrigin + taskListPath);
      await page.waitForSelector(listSearch, visible);
      if (verifyAccount) {
        await page.waitForFunction(() => document.body.innerText.includes('沃虎星图-厦门植之物商贸有限公司') &&
          /\b1783082009904138\b/.test(document.body.innerText), undefined, { timeout: visible.timeout });
      }
      await page.waitForFunction(() => /任务ID\s*[：:]\s*\d+|暂无任务/.test(document.body.innerText), undefined, { timeout: visible.timeout });
      await page.fill(listSearch, title);
      await page.press(listSearch, 'Enter');
      await page.waitForFunction(readSearchResults, title, { timeout: visible.timeout });
      let results = await page.evaluate(readSearchResults, title);
      if (!results) {
        await page.waitForFunction(readSearchResults, title, { timeout: visible.timeout });
        results = await page.evaluate(readSearchResults, title);
      }
      check(results && results.ids.length <= 1, '任务管理存在多个同名任务，或搜索结果已变化');
      [knownId] = results.ids;
    } finally {
      if (!lookup && !list) await page.close().catch(error => console.warn('星图任务查询页清理失败：', error.message));
    }
  }
  if (!knownId) return null;
  check(typeof knownId === 'string' && /^\d+$/.test(knownId), '已有星图任务 ID 须保留为完整数字字符串');
  const page = lookup ?? await openDetail(task, customerUrl(knownId), () => false);
  if (lookup) await page.goto(customerUrl(knownId).href);
  const detail = await readCustomerTask(page, title, knownId);
  check(/text "一口价范围"[\s\S]{0,450}text "300"[\s\S]{0,230}text "301"/.test(detail.contents) &&
    /text "10,000"\s+text "任务总预算"/.test(detail.contents) &&
    !/text "(?:已取消|任务已取消|已取消任务|任务已终止|草稿)"/.test(detail.contents), '同名任务的预算、报价或发布状态待核对');
  return { taskId: knownId, title, status: '已发布' };
}

export async function findUnrecordedDraft(task, title) {
  if (!task.peekTabs) return null;
  const tabs = await task.peekTabs(tab => tab.openedBy === 'agent' && tab.label &&
    URL.parse(tab.url)?.origin === xingtuOrigin && URL.parse(tab.url)?.pathname.includes('/recruit-form'));
  const matches = [];
  for (const tab of tabs) {
    if (await task.page(tab.label).evaluate(name => [...document.querySelectorAll('input')]
      .some(field => field.value === name), title)) matches.push(tab);
  }
  check(matches.length <= 1, '同一登记已有多张同名草稿，已保留待核对');
  return matches[0];
}

export async function prepareCustomerTask(task, record, { discardFailedForm = false, reuseLookup = false } = {}) {
  const knownTask = typeof record.identity.taskId === 'string' ? record.identity.taskId.trim() : record.identity.taskId;
  const automatic = discardFailedForm && !knownTask;
  const reserved = automatic ? await task.reserveFormPages(() => findUnrecordedDraft(task, record.taskTitle), { reuseLookup }) : null;
  const prior = reserved?.prior;
  // Validate a legacy draft against a freshly filled reference in one spare
  // tab. Never overwrite or close the legacy draft on a mismatch.
  const reference = prior ? reserved.lookup : null;
  let keepPages = false;
  try {
    const existing = await findPublishedTask(task, record.taskTitle, knownTask, reference ?? reserved?.lookup);
    if (existing) return { status: 'existing-task', name: existing.title, taskId: existing.taskId, budget: 10000, minimum: 300, maximum: 301 };
    const form = await prepareTaskForm(task, { name: record.taskTitle, category: record.identity.category,
      registrationRow: record.row, discardFailedForm, formPage: reference ?? reserved?.form });
    if (automatic) form.fingerprint = await draftFingerprint(reference ?? reserved.form);
    if (prior) {
      const original = task.page(prior.label);
      check(await original.url() === prior.url && await draftFingerprint(original) === form.fingerprint,
        '同名原草稿与当前登记模板的填写内容不同，已保留待核对');
      const [verified] = await recoverTabs(task, tab => tab.openedBy === 'agent' && tab.targetId === prior.targetId && tab.url === prior.url);
      check(verified, '原草稿已变化，需要重新核对');
      return { ...form, restoredDraft: true, page: verified.label, orderKey: new URL(prior.url).searchParams.get('order_key') };
    }
    keepPages = true;
    return reserved && reserved.lookup !== reserved.form ? { ...form, lookupPage: reserved.lookup.label } : form;
  } finally {
    if (reference) await reference.close().catch(error => {
      if (!/closed|not found/i.test(error.message)) throw error;
    });
    if (reserved?.form && !keepPages) await Promise.allSettled([...new Set([reserved.lookup, reserved.form])].map(tab => tab.close()));
  }
}

export async function recoverPreparedForm(task, form, title) {
  const isForm = tab => {
    const url = URL.parse(tab.url);
    return tab.openedBy === 'agent' && tab.label && url?.origin === xingtuOrigin &&
      url.pathname.includes('/recruit-form') && (!form.orderKey || url.searchParams.get('order_key') === form.orderKey);
  };
  const tabs = task.peekTabs ? await task.peekTabs(isForm) : (await task.tabs()).filter(isForm);
  const matches = [];
  for (const tab of tabs) {
    const match = await task.page(tab.label).evaluate(title => {
      const inputs = [...document.querySelectorAll('input')];
      if (inputs.filter(input => input.value === title).length !== 2) return null;
      return ['开始日期', '结束日期'].map(label => inputs.find(input => input.placeholder === label)?.value);
    }, title);
    if (match) matches.push({ tab, dates: match });
  }
  check(matches.length <= 1, '存在多张同名原表单，需要核对后续办');
  if (!matches.length) return null;
  const [{ tab, dates }] = matches;
  check(!form.states?.dates || JSON.stringify(dates) === JSON.stringify(form.states.dates), '原表单报名日期与回执不一致');
  const [recovered] = await recoverTabs(task, current =>
    current.targetId === tab.targetId && current.url === tab.url && isForm(current));
  check(recovered, '原表单页面已变化，需重新核对');
  return recovered;
}

export async function publishCustomerTask(task, record, { commit, beforeCommit, clearPendingRetry, otherCustomerSpace, freshForm = false }) {
  const { taskTitle: title, receipts } = record;
  let { pending } = record;
  const form = receipts['form-ready'];
  const known = form.taskId || (typeof record.identity.taskId === 'string' ? record.identity.taskId.trim() : record.identity.taskId);
  if (known || pending) {
    const [success] = form.page ? await recoverTabs(task, tab => tab.label === form.page && hasPath(tab.url, xingtuOrigin, publishSuccessPath)) : [];
    const successId = success && new URL(success.url).searchParams.get('task_id');
    const existing = await findPublishedTask(task, title, known || successId);
    if (existing) return existing;
    if (pending) {
      if (!clearPendingRetry) return { status: '待核实', stage: 'task-published' };
      await clearPendingRetry('星图任务管理列表已回读确认不存在同名已发布任务');
      pending = null;
      commit = true;
    }
  }
  const previous = form.page ? await recoverPreparedForm(task, form, title) : null;
  const prepared = previous ? form : await prepareCustomerTask(task, record, { discardFailedForm: commit });
  if (prepared.taskId) return { title, taskId: prepared.taskId, status: '已发布' };
  const page = previous ? await managedPage(task, previous) : task.page(prepared.page);
  if (previous && commit && !freshForm) {
    const held = (await task.tabs()).find(tab => tab.label === form.lookupPage && hasPath(tab.url, xingtuOrigin, taskListPath));
    let existing;
    try {
      existing = await findPublishedTask(task, title, undefined, held ? await managedPage(task, held) : undefined);
    } catch (error) {
      if (!otherCustomerSpace || !/Page budget reached/.test(error.message)) throw error;
      // Only the read-only lookup may use the other configured customer space.
      // Keep the original form and its submit receipt in the original space.
      const other = await otherCustomerSpace();
      const lookup = await other.newPage();
      try {
        existing = await findPublishedTask(other, title, undefined, lookup, true);
      } finally {
        await lookup.close();
      }
    }
    if (existing) return existing;
  }
  const valid = await page.evaluate(({ title, budgetSelector }) => {
    const text = document.body.innerText;
    const inputs = [...document.querySelectorAll('input')];
    return inputs.filter(input => input.value === title).length === 2 &&
      document.querySelector(budgetSelector)?.value === '10000' &&
      ['300', '301'].every(price => inputs.some(input => input.value === price)) &&
      text.includes('沃虎星图-厦门植之物商贸有限公司') && /\b1783082009904138\b/.test(text) &&
      /任务金额\s*[￥¥]?\s*10,000\.00/.test(text) && /平台服务费\s*[￥¥]?\s*500\.00/.test(text) &&
      /总计\s*[￥¥]?\s*10,500\.00/.test(text);
  }, { title, budgetSelector });
  check(valid, '发布前未核实客户账号、两个任务名称、报价或合计 ¥10,500');
  if (commit || previous && !freshForm) await fillQianchuanAccounts(page);
  const formSnapshot = await snapshot(page);
  const fees = formSnapshot.lastIndexOf('text "费用明细"');
  check(fees >= 0, '表单费用明细未显示');
  const controls = [...formSnapshot.slice(fees).matchAll(/^[ \t]+button \[ref=(\d+)[^\n]*\]\n[ \t]+text "发布任务"$/gm)];
  check(controls.length === 1, '未在已核对的表单中找到唯一的发布任务按钮');
  if (!commit) return { status: '待确认', stage: 'task-published', title, total: 10500 };
  await verifyQianchuanAccounts(page);
  const publishControls = await page.evaluate(() => [...document.querySelectorAll('button.next-step')]
    .filter(control => control.getClientRects().length && control.innerText.trim() === '发布任务' && !control.disabled).length);
  await beforeCommit();
  const notices = new Set();
  let checking = true;
  const noticeCheck = (async () => {
    while (checking) {
      const visibleNotices = await page.evaluate(() => [...document.querySelectorAll('[role="alert"], [role="dialog"], .el-message, .el-form-item__error, .ant-form-item-explain-error, [class*="toast"]')]
        .filter(node => node.getClientRects().length && node.innerText?.trim())
        .map(node => node.innerText.trim()));
      for (const notice of visibleNotices) notices.add(notice);
      if (checking) await new Promise(resolve => setTimeout(resolve, 250));
    }
  })().catch(() => {});
  try {
    await page.click(publishControls === 1 ? 'button.next-step' : `@${controls[0][1]}`,
      { label: '发布已核对的星图任务' });
    await page.waitForURL('**/publish-reconstruct/success**', { timeout: visible.timeout });
  } catch (error) {
    if (notices.size) throw new Error(`发布结果待核对，页面提示：${[...notices].join('、').slice(0, 250)}`, { cause: error });
    throw error;
  } finally {
    checking = false;
    await noticeCheck;
  }
  const successId = new URL(await page.url()).searchParams.get('task_id');
  check(/^\d+$/.test(successId ?? ''), '发布成功页未返回有效任务 ID');
  await page.waitForSelector(button('查看任务详情'), visible);
  await page.click(button('查看任务详情'), { label: '回读星图新任务' });
  const verified = await readCustomerTask(page, title, successId);
  return { title, taskId: verified.taskId, status: '已发布' };
}

export function orderRow({ name, id, mark = false, requireOrdered = false }) {
  const visible = element => element.getClientRects().length > 0;
  const people = [...document.querySelectorAll('tbody tr')].filter(row => visible(row) &&
    row.innerText.split('\n').some(line => line.trim() === name) &&
    new RegExp(`星图ID\\s*[：:]?\\s*${id}(?!\\d)`).test(row.innerText));
  if (people.length !== 1) return null;
  const [person] = people;
  const fixedTable = person.closest('.el-table');
  const root = fixedTable ?? person.closest('table');
  let related = [person];
  if (fixedTable) {
    const rowSelector = ':scope > tr.el-table__row';
    const ownRows = [...person.parentElement.querySelectorAll(rowSelector)];
    const index = ownRows.indexOf(person);
    const bodies = [...fixedTable.querySelectorAll('.el-table__body-wrapper tbody, .el-table__fixed-body-wrapper tbody')]
      .filter(body => body.closest('.el-table') === fixedTable);
    if (index < 0 || !bodies.includes(person.parentElement)) return null;
    const groups = bodies.map(body => [...body.querySelectorAll(rowSelector)]);
    if (groups.some(group => group.length !== ownRows.length)) return null;
    related = groups.map(group => group[index]);
  }
  const actions = related.flatMap(row => [...row.querySelectorAll('button')])
    .filter(action => visible(action) && !action.closest?.('td.is-hidden'));
  const ordered = actions.some(action => action.innerText.trim() === '已下单');
  const headers = [...root.querySelectorAll('th')].filter(cell =>
    visible(cell) && !cell.classList.contains('is-hidden') && cell.innerText.trim() === '报名价格');
  if (headers.length !== 1) return null;
  const priceColumns = [...headers[0].classList].filter(value => /_column_\d+$/.test(value));
  const prices = related.flatMap(row => [...row.cells]).filter(cell => visible(cell) && !cell.classList.contains('is-hidden') &&
    priceColumns.some(column => cell.classList.contains(column)));
  if (prices.length !== 1 || Number(prices[0].innerText.trim().replace(/[￥¥,]/g, '')) !== 300) return null;
  if (requireOrdered) return ordered ? { ordered } : null;
  const buttons = actions.filter(action => action.innerText.trim() === '下单' && !action.disabled);
  const canOrder = !ordered && buttons.length === 1;
  if (mark && canOrder) {
    for (const node of document.querySelectorAll('[data-xingtu-order-target]')) node.removeAttribute('data-xingtu-order-target');
    buttons[0].setAttribute('data-xingtu-order-target', id);
  }
  return ordered || canOrder ? { ordered, canOrder } : null;
}

export async function findOrderRow(page, target, { mark = false } = {}) {
  const deadline = Date.now() + 90000;
  const intervals = [3000, 5000, 8000, 12000];
  let searchById = false;
  for (let attempt = 0; Date.now() < deadline; attempt++) {
    if (attempt) await page.reload({ timeout: Math.min(visible.timeout, deadline - Date.now()) });
    const onlyUnordered = await page.evaluate(label => [...document.querySelectorAll('label')].some(item =>
      item.innerText.trim() === label && item.querySelector('input[type="checkbox"]')?.checked), orderFilter);
    if (onlyUnordered) await page.click(exactText(orderFilter), { label: '显示已下单达人' });
    const remaining = deadline - Date.now();
    if (remaining <= 0) break;
    await page.waitForSelector(creatorSearch, { ...visible, timeout: Math.min(visible.timeout, remaining) });
    // A previous ID search can temporarily show an empty or stale list. Load the
    // unfiltered list before matching the name, ID, price and action together.
    // If the unfiltered page omits the creator (e.g. pagination), search by ID.
    await page.fill(creatorSearch, searchById ? target.id : '');
    await page.press(creatorSearch, 'Enter');
    const timeout = Math.min(intervals[Math.min(attempt, intervals.length - 1)], deadline - Date.now());
    if (timeout <= 0) break;
    try {
      await page.waitForFunction(orderRow, target, { timeout });
      // The search response can redraw the table after the first matching row.
      // Recheck after it settles, and mark only the freshly verified button.
      await page.waitForTimeout(500);
      const found = await page.evaluate(orderRow, { ...target, mark });
      if (found) return found;
    } catch (error) {
      if (!String(error).includes('waitForFunction timed out')) throw error;
      searchById = !searchById;
    }
  }
  throw new Error('多次刷新报名名单后仍未核实目标达人及 300 元报价');
}

export async function orderFromCustomer(task, record, { commit, beforeCommit, clearPendingRetry, getCreatorSpace, withWrite = run => run() }) {
  const { taskId } = record;
  let isPending = Boolean(record.pending);
  const page = await openDetail(task, customerUrl(taskId), () => false);
  await readCustomerTask(page, record.taskTitle, taskId);
  const { creator: creatorName, creatorId } = accountFor(record.identity);
  const target = { name: creatorName, id: creatorId };
  if (commit || isPending || (await snapshot(page)).includes('dialog "下单"')) {
    await page.reload();
    await readCustomerTask(page, record.taskTitle, taskId);
  }
  const dispatchClose = 'button[aria-label="close 开启平台派单"]';
  const dispatchOpen = await page.evaluate(selector => [...document.querySelectorAll(selector)]
    .some(control => control.getClientRects().length > 0), dispatchClose);
  if (dispatchOpen) {
    await page.click(dispatchClose, { label: '关闭平台派单回执' });
    await page.waitForSelector(dispatchClose, { state: 'hidden', timeout: visible.timeout });
  }
  let row = await findOrderRow(page, target, { mark: !isPending });
  check(row, '客户页面未核实唯一的目标达人、报价或下单状态');
  let deliveryDate = record.pending?.attempt?.deliveryDate;
  const receipt = () => ({ taskId, creator: creatorName, price: 300, deliveryDate, status: '已下单' });
  if (row.ordered) {
    if (!deliveryDate) {
      const creatorPage = await openCreatorTask(await getCreatorSpace(), taskId, record.taskTitle, creatorName);
      const delivery = (await snapshot(creatorPage)).match(/text "请制作视频，交付截止时间"\s+text "(\d{4})年(\d{1,2})月(\d{1,2})日"/);
      check(delivery, '目标达人已下单，达人详情未读取到该订单的实际交付截止日');
      deliveryDate = [delivery[1], delivery[2].padStart(2, '0'), delivery[3].padStart(2, '0')].join('-');
    }
    return receipt();
  }
  if (isPending) {
    if (!clearPendingRetry || !row.canOrder) return { status: '待核实', stage: 'ordered' };
    await clearPendingRetry('客户侧报名列表已回读确认目标达人仍处于未下单状态');
    isPending = false;
    commit = true;
    row = await findOrderRow(page, target, { mark: true });
    check(row && !row.ordered && row.canOrder, '重新标记目标达人下单按钮未通过');
  }
  check(row.canOrder, '打开下单弹窗前未核实目标达人和 300 元报价');
  await page.click(`[data-xingtu-order-target="${creatorId}"]`, { label: '打开目标达人下单' });
  await page.waitForSelector(button('立即下单'), visible);
  deliveryDate = (await snapshot(page)).match(/dialog "下单"[\s\S]*?text "交付截止日期"[\s\S]*?textbox [^\n]+\n\s*text "(\d{4}-\d{2}-\d{2})"/)?.[1];
  check(deliveryDate, '下单弹窗的交付截止日待核对');
  if (!commit) return { status: '待确认', stage: 'ordered', taskId, creator: creatorName, price: 300, deliveryDate };
  await withWrite(async () => {
    check(hasPath(await page.url(), xingtuOrigin, customerDetailPath + taskId), '下单提交前页面已离开本单');
    await beforeCommit({ deliveryDate });
    await page.click(button('立即下单'), { label: '提交目标达人订单' });
    const confirmTarget = { ...target, requireOrdered: true };
    let final;
    try {
      await page.waitForFunction(orderRow, confirmTarget, { timeout: visible.timeout });
      await readCustomerTask(page, record.taskTitle, taskId);
      final = await page.evaluate(orderRow, confirmTarget);
    } catch {
      // The submission was already attempted. Refresh only to read its result.
      await page.reload();
      await readCustomerTask(page, record.taskTitle, taskId);
      final = await findOrderRow(page, target);
    }
    check(final?.ordered, '已提交下单，需回读同一达人确认结果');
  });
  return receipt();
}
