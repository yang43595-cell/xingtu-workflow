import { accountFor, customerAccount, pricingFor, qianchuanAccountsFor } from './category.mjs';
import { button, check, customerDetailPath, draftFingerprint, ensureCustomerSession, exactText, hasPath, managedPage,
  openCreatorTask, openDetail, openOrderSpace, readCustomerTask, recoverTabs, snapshot, taskListPath, visible, xingtuOrigin } from './browser.mjs';
import { activeBrandId } from './config/brand.mjs';
import { fillQianchuanAccounts, prepareTaskForm, verifyQianchuanAccounts } from './task-form.mjs';

const listSearch = 'input[placeholder="请输入任务ID/名称"]';
const publishSuccessPath = '/ad/creator/publish-reconstruct/success';
const budgetSelector = 'input[placeholder="请输入本次预算金额，仅支持输入整数"]';
const orderFilter = '只看未下单的达人';
const creatorSearch = 'input[placeholder="点击输入星图ID"]';
const platformNoticeSelector = '[role="alert"], [role="dialog"], .xt-message, .xt-notification, .xt-modal, .el-message, .el-notification, .el-message-box, .el-form-item__error, .ant-form-item-explain-error, [class*="toast"]';
const insufficientBalanceNotice = /(?:账户|可用)?余额不足|可用金额不足|预算不足.*充值|请先充值|去充值/;
const userControlNotice = /permission prompt|control(?: of this task space)? is with the user|under user control/i;
const formatMoney = num => num.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });

export const INSUFFICIENT_CUSTOMER_BALANCE_CODE = 'XINGTU_CUSTOMER_INSUFFICIENT_BALANCE';

export function insufficientCustomerBalanceError(detail = '', requiredBalance) {
  const clean = String(detail ?? '').trim();
  const suffix = clean ? `（${clean}）` : '';
  return Object.assign(new Error(`星图客户账户余额不足${suffix}`), {
    code: INSUFFICIENT_CUSTOMER_BALANCE_CODE,
    ...(Number.isFinite(requiredBalance) && requiredBalance > 0 ? { requiredBalance } : {}),
  });
}

export function isInsufficientCustomerBalanceError(error) {
  for (let current = error; current; current = current.cause) {
    if (current?.code === INSUFFICIENT_CUSTOMER_BALANCE_CODE || /星图客户账户余额不足/.test(current?.message ?? '')) {
      return true;
    }
  }
  return false;
}

export function taskCreationBalance(entry) {
  const { budget } = pricingFor(entry);
  return budget + Math.round(budget * 0.05);
}

export function readOrderPayable(contents) {
  const lines = contents.split('\n');
  const start = lines.findIndex(line => /^\s*dialog "下单"(?:\s|$)/.test(line));
  if (start < 0) return null;
  const indent = lines[start].match(/^\s*/)[0].length;
  const items = [];
  for (const line of lines.slice(start + 1)) {
    if (line.trim() && line.match(/^\s*/)[0].length <= indent) break;
    items.push(line);
  }
  const dialog = items.join('\n');
  const amounts = [...dialog.matchAll(/text "(?:本次应付|本次需支付|应付总额|应付金额|支付总额|实付金额|订单总额|合计)(?:\s*[：:]?\s*[¥￥]?\s*([\d,]+(?:\.\d{1,2})?)"|\s*[：:]?"\s+(?:text "[¥￥]"\s+)?text "[¥￥]?\s*([\d,]+(?:\.\d{1,2})?)")/g)]
    .map(match => Number((match[1] ?? match[2]).replaceAll(',', '')));
  const unique = [...new Set(amounts)];
  return unique.length === 1 && unique[0] > 0 ? unique[0] : null;
}

export async function readCustomerAvailableBalance(page) {
  if (!page || typeof page.evaluate !== 'function') return null;
  try {
    const currentUrl = typeof page.url === 'function' ? await page.url() : '';
    if (!currentUrl || URL.parse(currentUrl)?.origin !== xingtuOrigin) return null;
    const info = await page.evaluate(async () => {
      if (typeof window === 'undefined' || typeof fetch !== 'function') return null;
      const response = await fetch('/gw/api/demander/info', { credentials: 'include' });
      if (!response?.ok) return null;
      return response.json();
    });
    if (!info || typeof info !== 'object' || info.base_resp?.status_code !== 0) return null;
    const cash = Number(info.valid_cash_abs);
    if (info.valid_cash_abs == null || info.valid_cash_abs === '' || !Number.isFinite(cash)) return null;
    const grant = Number.isFinite(Number(info.valid_grant_abs)) ? Number(info.valid_grant_abs) : 0;
    const credit = Number.isFinite(Number(info.valid_credit_abs)) && Number(info.valid_credit_abs) > 0
      ? Number(info.valid_credit_abs)
      : 0;
    return (cash + grant + credit) / 10000;
  } catch (error) {
    if (userControlNotice.test(error.message)) throw error;
    return null;
  }
}

export async function probeCustomerAvailableBalance() {
  const name = `星图客户-余额检查-${activeBrandId}`;
  const previous = (await listTaskSpaces()).find(space => space.name === name);
  if (previous && previous.ownership !== 'agent') return null;
  const task = await openOrderSpace(name, customerAccount.space);
  let userControl = false;
  try {
    const page = (await task.pages())[0] ?? await task.newPage();
    await page.goto(xingtuOrigin + '/', { timeout: 12000 });
    await page.waitForFunction(({ companyName, accountId }) => {
      const text = document.body?.innerText ?? '';
      return text.includes(companyName) && new RegExp(`(?:^|\\b)ID\\s*[：:]?\\s*${accountId}(?!\\d)`, 'im').test(text);
    }, customerAccount, { timeout: 8000 });
    await page.goto(xingtuOrigin + '/ad', { timeout: 12000 });
    const location = URL.parse(await page.url());
    if (location?.origin !== xingtuOrigin || !/^\/ad(?:\/|$)/.test(location.pathname)) return null;
    return await readCustomerAvailableBalance(page);
  } catch (error) {
    userControl = userControlNotice.test(error.message);
    throw error;
  } finally {
    if (!userControl) await task.finish({ keep: [] });
  }
}

function searchQueryForTitle(title) {
  const chars = [...String(title ?? '')];
  return chars.length > 18 ? chars.slice(-18).join('').trim() : String(title ?? '');
}

function readSearchResults(arg) {
  const title = typeof arg === 'string' ? arg : arg.title;
  const query = typeof arg === 'string' ? arg : arg.query;
  if (document.querySelector('input[placeholder="请输入任务ID/名称"]')?.value.trim() !== query) return null;
  const text = document.body.innerText ?? '';
  const fullText = document.body.textContent || text;
  const total = text.match(/共\s*(\d+)\s*条/) ?? fullText.match(/共\s*(\d+)\s*条/);
  if (total?.[1] === '0' && (text.includes('暂无任务') || fullText.includes('暂无任务'))) return { ids: [] };
  const bodyRows = typeof document.querySelectorAll === 'function'
    ? [...document.querySelectorAll('.el-table__body-wrapper tr.el-table__row')]
    : [];
  let rows;
  if (bodyRows.length) {
    rows = bodyRows.flatMap(tr => {
      const nameNode = tr.querySelector('.demand-name span, .demand-name, .task-title');
      const name = nameNode?.textContent?.trim();
      const id = tr.querySelector('.task-id')?.textContent?.match(/任务ID\s*[：:]\s*(\d+)/)?.[1];
      return name && id ? [[null, name, id]] : [];
    });
  } else {
    const rawMatches = [...text.matchAll(/^([^\n]+)\n\s*任务ID\s*[：:]\s*(\d+)\s*$/gm)];
    const seen = new Set();
    rows = rawMatches.filter(row => {
      const key = `${row[1].trim()}:${row[2]}`;
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    });
  }
  if (!total || !rows.length || rows.some(row => !row[1].trim().includes(query))) return null;
  const totalCount = Number(total[1]);
  const pageMatchesTotal = query === title
    ? totalCount === rows.length
    : (totalCount <= 10 ? totalCount === rows.length : rows.length >= 10);
  if (!pageMatchesTotal) return null;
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
      try {
        await page.goto(xingtuOrigin + taskListPath);
      } catch (error) {
        if (!/goto timed out.*waiting for load/i.test(error?.message ?? '')) throw error;
      }
      await ensureCustomerSession(page, xingtuOrigin + taskListPath);
      await page.waitForSelector(listSearch, visible);
      try {
        await page.waitForFunction(() => {
          const text = document.body.innerText ?? '';
          const fullText = document.body.textContent || text;
          if (text.includes('权限不足，请切换身份') || text.includes('尚未完成全部资质认证')) return 'ROLE_MISMATCH';
          return /任务ID\s*[：:]\s*\d+|暂无任务/.test(fullText) ? true : false;
        }, undefined, { timeout: visible.timeout });
      } catch (error) {
        await ensureCustomerSession(page, xingtuOrigin + taskListPath);
        throw error;
      }
      if (await page.evaluate(() => {
        const text = document.body?.innerText ?? '';
        return text.includes('权限不足，请切换身份') || text.includes('尚未完成全部资质认证');
      })) {
        await ensureCustomerSession(page, xingtuOrigin + taskListPath);
        await page.waitForSelector(listSearch, visible);
      }
      if (verifyAccount && customerAccount.companyName && customerAccount.accountId) {
        await page.waitForFunction(({ companyName, accountId }) => {
          const text = document.body.textContent || document.body.innerText;
          return text.includes(companyName) && new RegExp(`\\b${accountId}\\b`).test(text);
        }, { companyName: customerAccount.companyName, accountId: String(customerAccount.accountId) }, { timeout: visible.timeout });
      }
      await page.waitForFunction(() => /任务ID\s*[：:]\s*\d+|暂无任务/.test(document.body.textContent || document.body.innerText), undefined, { timeout: visible.timeout });
      const query = searchQueryForTitle(title);
      const searchTarget = query === title ? title : { query, title };
      await page.fill(listSearch, query);
      await page.press(listSearch, 'Enter');
      if (typeof page.evaluate === 'function') {
        await page.evaluate(() => {
          const input = document.querySelector('input[placeholder="请输入任务ID/名称"]');
          input?.parentElement?.querySelector('.i-icon-xt-icon-search-plus')?.click();
        });
      }
      await page.waitForFunction(readSearchResults, searchTarget, { timeout: visible.timeout });
      let results = await page.evaluate(readSearchResults, searchTarget);
      if (!results) {
        await page.waitForFunction(readSearchResults, searchTarget, { timeout: visible.timeout });
        results = await page.evaluate(readSearchResults, searchTarget);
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
  const pricing = pricingFor();
  const budgetComma = pricing.budget.toLocaleString('en-US');
  const pricePattern = new RegExp(`text "一口价范围"[\\s\\S]{0,450}text "${pricing.price}"[\\s\\S]{0,230}text "${pricing.maxPrice}"`);
  const budgetPattern = new RegExp(`text "${budgetComma.replace(/,/g, ',')}"\\s+text "任务总预算"`);
  check(pricePattern.test(detail.contents) &&
    budgetPattern.test(detail.contents) &&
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
    const lookupPage = reference ?? reserved?.lookup;
    const formPage = reference ?? reserved?.form;
    const existing = await findPublishedTask(task, record.taskTitle, knownTask, lookupPage);
    if (existing) {
      const pricing = pricingFor(record.identity);
      return { status: 'existing-task', name: existing.title, taskId: existing.taskId, budget: pricing.budget, minimum: pricing.price, maximum: pricing.maxPrice };
    }
    const pricing = pricingFor(record.identity);
    const requiredTotal = taskCreationBalance(record.identity);
    const availableBalance = await readCustomerAvailableBalance(lookupPage ?? formPage);
    if (availableBalance !== null && availableBalance + 1e-6 < requiredTotal) {
      throw insufficientCustomerBalanceError(`可用 ¥${formatMoney(availableBalance)}，建单需 ¥${formatMoney(requiredTotal)}`, requiredTotal);
    }
    const form = await prepareTaskForm(task, { name: record.taskTitle, category: record.identity.category,
      registrationRow: record.row, discardFailedForm, formPage,
      alreadyOnTaskList: Boolean(!knownTask && lookupPage && lookupPage === formPage) });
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
  const pricing = pricingFor(record.identity);
  const serviceFee = Math.round(pricing.budget * 0.05);
  const totalAmount = pricing.budget + serviceFee;
  const valid = await page.evaluate(({ title, budgetSelector, budgetStr, prices, companyName, accountId, budgetMoney, feeMoney, totalMoney }) => {
    const text = document.body.innerText;
    const inputs = [...document.querySelectorAll('input')];
    const esc = value => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const accountOk = (!companyName || text.includes(companyName)) &&
      (!accountId || new RegExp(`\\b${esc(accountId)}\\b`).test(text));
    return inputs.filter(input => input.value === title).length === 2 &&
      document.querySelector(budgetSelector)?.value === budgetStr &&
      prices.every(price => inputs.some(input => input.value === price)) &&
      accountOk &&
      new RegExp(`任务金额\\s*[￥¥]?\\s*${esc(budgetMoney)}`).test(text) &&
      new RegExp(`平台服务费\\s*[￥¥]?\\s*${esc(feeMoney)}`).test(text) &&
      new RegExp(`总计\\s*[￥¥]?\\s*${esc(totalMoney)}`).test(text);
  }, {
    title,
    budgetSelector,
    budgetStr: String(pricing.budget),
    prices: [String(pricing.price), String(pricing.maxPrice)],
    companyName: customerAccount.companyName ?? '',
    accountId: String(customerAccount.accountId ?? ''),
    budgetMoney: formatMoney(pricing.budget),
    feeMoney: formatMoney(serviceFee),
    totalMoney: formatMoney(totalAmount),
  });
  check(valid, `发布前未核实客户账号、两个任务名称、报价或合计 ¥${totalAmount.toLocaleString('en-US')}`);
  const expectedQianchuan = qianchuanAccountsFor(record.identity);
  if (commit || previous && !freshForm) await fillQianchuanAccounts(page, expectedQianchuan);
  const formSnapshot = await snapshot(page);
  const fees = formSnapshot.lastIndexOf('text "费用明细"');
  check(fees >= 0, '表单费用明细未显示');
  const controls = [...formSnapshot.slice(fees).matchAll(/^[ \t]+button \[ref=(\d+)[^\n]*\]\n[ \t]+text "发布任务"$/gm)];
  check(controls.length === 1, '未在已核对的表单中找到唯一的发布任务按钮');
  if (!commit) return { status: '待确认', stage: 'task-published', title, total: totalAmount };
  await verifyQianchuanAccounts(page, expectedQianchuan);
  const availableBeforePublish = await readCustomerAvailableBalance(page);
  if (availableBeforePublish !== null && availableBeforePublish + 1e-6 < totalAmount) {
    throw insufficientCustomerBalanceError(`可用 ¥${formatMoney(availableBeforePublish)}，发布需 ¥${formatMoney(totalAmount)}`, totalAmount);
  }
  const publishControls = await page.evaluate(() => [...document.querySelectorAll('button.next-step')]
    .filter(control => control.getClientRects().length && control.innerText.trim() === '发布任务' && !control.disabled).length);
  await beforeCommit();
  const notices = new Set();
  let checking = true;
  const noticeCheck = (async () => {
    while (checking) {
      const visibleNotices = await page.evaluate(selector => [...document.querySelectorAll(selector)]
        .filter(node => node.getClientRects().length && node.innerText?.trim())
        .map(node => node.innerText.trim()), platformNoticeSelector);
      for (const notice of visibleNotices) notices.add(notice);
      if (checking) await new Promise(resolve => setTimeout(resolve, 250));
    }
  })().catch(() => {});
  try {
    await page.click(publishControls === 1 ? 'button.next-step' : `@${controls[0][1]}`,
      { label: '发布已核对的星图任务' });
    await page.waitForURL('**/publish-reconstruct/success**', { timeout: visible.timeout });
  } catch (error) {
    const noticeText = [...notices].join('、');
    if (insufficientBalanceNotice.test(noticeText)) {
      throw insufficientCustomerBalanceError(noticeText.slice(0, 120), totalAmount);
    }
    const currentUrl = typeof page.url === 'function' ? await page.url().catch(() => '') : '';
    if (currentUrl.includes('#settle-block') || /waitForURL timed out/.test(error?.message ?? '')) {
      const availableAfter = await readCustomerAvailableBalance(page);
      if (availableAfter !== null && availableAfter + 1e-6 < totalAmount) {
        throw insufficientCustomerBalanceError(`可用 ¥${formatMoney(availableAfter)}，发布需 ¥${formatMoney(totalAmount)}`, totalAmount);
      }
    }
    if (notices.size) throw new Error(`发布结果待核对，页面提示：${noticeText.slice(0, 250)}`, { cause: error });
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

export function orderRow({ name, id, mark = false, requireOrdered = false, expectedPrice = 300 }) {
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
  if (prices.length !== 1 || Number(prices[0].innerText.trim().replace(/[￥¥,]/g, '')) !== expectedPrice) return null;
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
  const expectedPrice = pricingFor(record.identity).price;
  const target = { name: creatorName, id: creatorId, expectedPrice };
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
  const receipt = () => ({ taskId, creator: creatorName, price: expectedPrice, deliveryDate, status: '已下单' });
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
  check(row.canOrder, `打开下单弹窗前未核实目标达人和 ${expectedPrice} 元报价`);
  await page.click(`[data-xingtu-order-target="${creatorId}"]`, { label: '打开目标达人下单' });
  await page.waitForSelector(button('立即下单'), visible);
  const orderDialog = await snapshot(page);
  deliveryDate = orderDialog.match(/dialog "下单"[\s\S]*?text "交付截止日期"[\s\S]*?textbox [^\n]+\n\s*text "(\d{4}-\d{2}-\d{2})"/)?.[1];
  check(deliveryDate, '下单弹窗的交付截止日待核对');
  if (!commit) return { status: '待确认', stage: 'ordered', taskId, creator: creatorName, price: expectedPrice, deliveryDate };
  const requiredBalance = readOrderPayable(orderDialog);
  await withWrite(async () => {
    check(hasPath(await page.url(), xingtuOrigin, customerDetailPath + taskId), '下单提交前页面已离开本单');
    if (requiredBalance !== null) {
      const balance = await readCustomerAvailableBalance(page);
      if (balance !== null && balance + 1e-6 < requiredBalance) {
        throw insufficientCustomerBalanceError(`可用 ¥${formatMoney(balance)}，下单需 ¥${formatMoney(requiredBalance)}`, requiredBalance);
      }
    }
    await beforeCommit({ deliveryDate });
    const notices = new Set();
    let checking = true;
    const noticeCheck = (async () => {
      while (checking) {
        const visibleNotices = await page.evaluate(selector => [...document.querySelectorAll(selector)]
          .filter(node => node.getClientRects().length && node.innerText?.trim())
          .map(node => node.innerText.trim()), platformNoticeSelector);
        for (const notice of visibleNotices) notices.add(notice);
        if (checking) await new Promise(resolve => setTimeout(resolve, 250));
      }
    })().catch(() => {});
    let final;
    try {
      await page.click(button('立即下单'), { label: '提交目标达人订单' });
      const confirmTarget = { ...target, requireOrdered: true };
      try {
        await page.waitForFunction(orderRow, confirmTarget, { timeout: visible.timeout });
        await readCustomerTask(page, record.taskTitle, taskId);
        final = await page.evaluate(orderRow, confirmTarget);
      } catch {
        const noticeText = [...notices].join('、');
        if (insufficientBalanceNotice.test(noticeText)) {
          throw insufficientCustomerBalanceError(noticeText.slice(0, 120), requiredBalance);
        }
        // The submission was already attempted. Refresh only to read its result.
        await page.reload();
        await readCustomerTask(page, record.taskTitle, taskId);
        final = await findOrderRow(page, target);
      }
    } finally {
      checking = false;
      await noticeCheck;
    }
    const noticeText = [...notices].join('、');
    if (!final?.ordered && insufficientBalanceNotice.test(noticeText)) {
      throw insufficientCustomerBalanceError(noticeText.slice(0, 120), requiredBalance);
    }
    check(final?.ordered, '已提交下单，需回读同一达人确认结果');
  });
  return receipt();
}

export function readCommercialPreAudit(drawerText = '') {
  const text = String(drawerText ?? '');
  const match = text.match(/巨量千川预审\s*\n\s*([^\n]+)(?:\n([\s\S]*?))?(?=\n巨量千川品牌广告审核|\n视频确认结果|\n视频内容|$)/);
  if (!match) return { state: 'unknown', headline: '', detail: '' };
  const headline = match[1].trim();
  const detail = (match[2] ?? '').replace(/\s+/g, ' ').trim();
  if (/未通过|不通过|拒绝/.test(headline)) {
    const summary = (detail || headline).replace(/^您好[，,]\s*/, '').slice(0, 160);
    return { state: 'rejected', headline, detail, reason: `千川预审未通过：${summary}` };
  }
  if (headline.includes('预审通过')) {
    return { state: 'passed', headline, detail };
  }
  return { state: 'pending', headline, detail };
}

export function readCustomerDeliveryAudits(drawerText = '') {
  const lines = drawerText.split(/\r?\n/).map(line => line.trim()).filter(Boolean);
  const sections = [
    ['安全初审', /^审核通过$/],
    ['内容审核', /^(?:内容审核已?通过|审核通过)(?:[，,。]|$)/],
    ['风险剧目版权审核', /^审核通过$/],
    ['巨量千川预审', /^预审通过(?:[，,。]|$)/],
  ];
  const optional = ['视频时长', '话题审核', '指定达人', '视频重复'];
  const headings = new Set([...sections.map(([label]) => label), ...optional, '商业审核', '巨量千川品牌广告审核', '视频确认结果', '视频内容']);
  const observed = [...sections, ...optional.filter(label => lines.includes(label)).map(label => [label, /^审核通过$/])]
    .map(([label, passed]) => ({
      label, passed,
      headlines: lines.flatMap((line, index) =>
        line === label && lines[index + 1] && !headings.has(lines[index + 1]) ? [lines[index + 1]] : []),
    }));
  const denied = observed.find(({ headlines }) => headlines.some(headline => /未通过|不通过|拒绝/.test(headline)));
  if (denied) {
    if (denied.label === '巨量千川预审') return readCommercialPreAudit(drawerText);
    const headline = denied.headlines.find(text => /未通过|不通过|拒绝/.test(text));
    return { state: 'rejected', headline, reason: `${denied.label}：${headline}` };
  }
  const pending = observed.find(({ passed, headlines }) => !headlines.length || !headlines.every(text => passed.test(text)));
  return pending ? { state: 'pending', headline: pending.label } : { state: 'passed' };
}

export function customerDeliveryRowState({ creator, clickConfirm = false, clickDetail = false, expectedItemId } = {}) {
  const tables = [...document.querySelectorAll('.el-table')].filter(table => table.getClientRects().length > 0);
  const matches = [];
  for (const table of tables) {
    const leftRows = [...table.querySelectorAll('.el-table__fixed tbody tr')];
    const bodyRows = [...table.querySelectorAll('.el-table__body-wrapper tbody tr')];
    const rightRows = [...table.querySelectorAll('.el-table__fixed-right tbody tr')];
    const count = Math.max(bodyRows.length, leftRows.length);
    for (let i = 0; i < count; i++) {
      const creatorSource = leftRows[i]?.innerText || bodyRows[i]?.innerText || '';
      const creatorLines = creatorSource.split('\n').map(line => line.trim()).filter(Boolean);
      if (creatorLines.includes(creator)) {
        matches.push({ leftRow: leftRows[i], bodyRow: bodyRows[i], rightRow: rightRows[i] });
      }
    }
  }
  if (!matches.length) return { found: false };
  if (matches.length > 1) return { found: true, ambiguous: true };
  const { bodyRow, rightRow } = matches[0];
  const bodyText = (bodyRow?.innerText ?? '').replace(/\s+/g, ' ').trim();
  const rightText = (rightRow?.innerText ?? '').replace(/\s+/g, ' ').trim();
  const itemId = bodyText.match(/视频\s*ID\s*[：:]?\s*(\d+)/i)?.[1] ?? null;
  if (expectedItemId && itemId !== expectedItemId) return { found: true, state: 'work-changed' };
  if (clickDetail) {
    const detailBtn = [...(bodyRow?.querySelectorAll('button, a, span, [role="button"]') ?? [])]
      .find(el => el.innerText?.trim() === '查看详情' && el.getClientRects().length > 0);
    if (detailBtn) detailBtn.click();
    return { found: true, detailClicked: Boolean(detailBtn), itemId, bodyText };
  }
  if (bodyText.includes('待您确认视频')) {
    const container = rightRow ?? bodyRow;
    const btn = [...(container?.querySelectorAll('button, [role="button"]') ?? [])]
      .find(el => el.innerText?.trim() === '确认视频' && el.getClientRects().length > 0);
    if (clickConfirm && btn) {
      btn.click();
      return { found: true, state: 'pending-confirm', canConfirm: true, clicked: true };
    }
    return { found: true, state: 'pending-confirm', canConfirm: Boolean(btn), clicked: false };
  }
  if (/已完成发布|待视频发布|视频已结算/.test(bodyText) || /待视频发布|视频投广|取消合作/.test(rightText)) {
    return { found: true, state: 'already-confirmed', bodyText };
  }
  return { found: true, state: 'other', bodyText };
}

async function inspectCustomerRowAudits(page, creator, work) {
  await page.evaluate(() => {
    for (const closeBtn of document.querySelectorAll('.el-drawer__close-btn, .el-dialog__headerbtn')) {
      if (closeBtn.getClientRects().length > 0) closeBtn.click();
    }
  });
  await page.waitForFunction(() => ![...document.querySelectorAll('[role="dialog"], .el-drawer, .el-dialog')]
    .some(el => el.getClientRects().length > 0 && el.innerText.includes('巨量千川预审')),
  undefined, { timeout: 5000 }).catch(() => {});
  const opened = await page.evaluate(customerDeliveryRowState, { creator, clickDetail: true });
  if (!opened?.found || !opened.detailClicked || !opened.itemId) return { state: 'unknown', headline: '未能核对视频 ID' };
  const expectedItemId = opened.itemId;
  await page.waitForFunction(itemId => [...document.querySelectorAll('[role="dialog"], .el-drawer, .el-dialog')]
    .some(el => el.getClientRects().length > 0 && el.innerText.includes('巨量千川预审') &&
      el.innerText.includes(itemId)),
  expectedItemId, { timeout: 8000 }).catch(() => {});
  if (typeof page.waitForTimeout === 'function') await page.waitForTimeout(200);
  const drawerText = await page.evaluate(itemId => {
    const drawer = [...document.querySelectorAll('[role="dialog"], .el-drawer, .el-dialog')]
      .find(el => el.getClientRects().length > 0 && el.innerText.includes('巨量千川预审') &&
        el.innerText.includes(itemId));
    return drawer?.innerText ?? '';
  }, expectedItemId);
  await page.evaluate(() => {
    for (const closeBtn of document.querySelectorAll('.el-drawer__close-btn, .el-dialog__headerbtn')) {
      if (closeBtn.getClientRects().length > 0) closeBtn.click();
    }
  });
  await page.waitForFunction(() => ![...document.querySelectorAll('[role="dialog"], .el-drawer, .el-dialog')]
    .some(el => el.getClientRects().length > 0 && el.innerText.includes('巨量千川预审')),
  undefined, { timeout: 5000 }).catch(() => {});
  if (work?.itemId) {
    if (String(work.itemId) !== expectedItemId) return { state: 'unknown', headline: '作品 ID 已变化' };
  } else {
    const uploaded = drawerText.match(/上传时间\s*[：:]?\s*(\d{4}-\d{2}-\d{2}\s+\d{2}:\d{2})/)?.[1];
    if (!uploaded || uploaded !== work?.time?.slice(0, 16)) return { state: 'unknown', headline: '作品上传时间未核实' };
  }
  return { ...readCustomerDeliveryAudits(drawerText), itemId: expectedItemId };
}

export async function confirmCustomerTaskDeliveries(page, { taskId, creators = [], works = new Map() } = {}) {
  check(/^\d+$/.test(taskId ?? ''), '客户确认视频需要完整的数字任务 ID');
  const uniqueCreators = [...new Set(creators.filter(Boolean))];
  const outcomes = new Map();
  if (!uniqueCreators.length) return outcomes;

  const targetUrl = customerUrl(taskId).href;
  try {
    await page.goto(targetUrl);
  } catch (error) {
    if (!/goto timed out.*waiting for load/i.test(error?.message ?? '')) throw error;
  }
  await ensureCustomerSession(page, targetUrl);
  await page.waitForFunction(id => {
    const text = document.body?.innerText ?? '';
    return new RegExp(`任务ID\\s*[：:]?\\s*${id}(?!\\d)`).test(text) && text.includes('达人交付情况');
  }, taskId, { timeout: 25000 });
  check(hasPath(await page.url(), xingtuOrigin, customerDetailPath + taskId), '客户确认视频页面的任务 ID 与本单不符');

  await page.click('css=[role="tab"]:has-text("达人交付情况") >> nth=0', { label: '切换到 达人交付情况' });
  await page.waitForFunction(() => {
    const text = document.body?.innerText ?? '';
    if (!text.includes('达人交付状态') || text.includes('加载中')) return false;
    const hasRows = [...document.querySelectorAll('.el-table')]
      .some(table => table.getClientRects().length > 0 && table.querySelectorAll('.el-table__body-wrapper tbody tr').length > 0);
    return hasRows || /暂无数据|共\s*0\s*条/.test(text);
  }, undefined, { timeout: 15000 });
  if (typeof page.waitForTimeout === 'function') await page.waitForTimeout(400);

  for (const creator of uniqueCreators) {
    const inspected = await page.evaluate(customerDeliveryRowState, { creator, clickConfirm: false });
    if (!inspected?.found) {
      outcomes.set(creator, { status: 'not-found' });
      continue;
    }
    if (inspected.ambiguous) {
      outcomes.set(creator, { status: 'ambiguous' });
      continue;
    }
    if (!['pending-confirm', 'already-confirmed'].includes(inspected.state)) {
      outcomes.set(creator, { status: inspected.state ?? 'other' });
      continue;
    }

    const preAudit = await inspectCustomerRowAudits(page, creator, works.get(creator));
    if (preAudit.state === 'rejected') {
      outcomes.set(creator, { status: 'commercial-rejected', reason: preAudit.reason });
      continue;
    }
    if (preAudit.state !== 'passed') {
      outcomes.set(creator, { status: 'commercial-pending', headline: preAudit.headline, workVerified: Boolean(preAudit.itemId) });
      continue;
    }

    if (inspected.state === 'already-confirmed') {
      outcomes.set(creator, { status: 'already-confirmed', commercialPassed: true });
      continue;
    }

    const rowState = await page.evaluate(customerDeliveryRowState, { creator, clickConfirm: true, expectedItemId: preAudit.itemId });
    if (rowState?.state !== 'pending-confirm' || !rowState.clicked) {
      outcomes.set(creator, { status: rowState?.state ?? 'other' });
      continue;
    }

    await page.waitForFunction(() => [...document.querySelectorAll('.el-dialog')]
      .some(dialog => dialog.getClientRects().length > 0 && dialog.innerText.includes('确认视频后将按设定的视频发布方式发布')),
    undefined, { timeout: 10000 });

    const submitted = await page.evaluate(() => {
      const dialog = [...document.querySelectorAll('.el-dialog')]
        .find(el => el.getClientRects().length > 0 && el.innerText.includes('确认视频后将按设定的视频发布方式发布'));
      if (!dialog) return false;
      const immediateLabel = [...dialog.querySelectorAll('label')]
        .find(label => label.innerText.trim().includes('确认视频后立即发布'));
      const isChecked = immediateLabel?.classList.contains('is-checked') || immediateLabel?.querySelector('input')?.checked;
      if (immediateLabel && !isChecked) immediateLabel.click();
      const confirmBtn = [...dialog.querySelectorAll('button.el-button--primary')]
        .find(btn => btn.innerText.trim() === '确认视频' && btn.getClientRects().length > 0);
      if (!confirmBtn) return false;
      confirmBtn.click();
      return true;
    });
    check(submitted, '确认视频弹窗未找到提交按钮');

    await page.waitForFunction(targetCreator => {
      const tables = [...document.querySelectorAll('.el-table')].filter(table => table.getClientRects().length > 0);
      for (const table of tables) {
        const leftRows = [...table.querySelectorAll('.el-table__fixed tbody tr')];
        const bodyRows = [...table.querySelectorAll('.el-table__body-wrapper tbody tr')];
        const rightRows = [...table.querySelectorAll('.el-table__fixed-right tbody tr')];
        const count = Math.max(bodyRows.length, leftRows.length);
        for (let i = 0; i < count; i++) {
          const creatorSource = leftRows[i]?.innerText || bodyRows[i]?.innerText || '';
          const creatorLines = creatorSource.split('\n').map(line => line.trim()).filter(Boolean);
          if (!creatorLines.includes(targetCreator)) continue;
          const bodyText = (bodyRows[i]?.innerText ?? '').replace(/\s+/g, ' ').trim();
          const rightText = (rightRows[i]?.innerText ?? '').replace(/\s+/g, ' ').trim();
          return !bodyText.includes('待您确认视频') &&
            (/已完成发布|待视频发布|视频已结算/.test(bodyText) || /待视频发布|视频投广/.test(rightText));
        }
      }
      return false;
    }, creator, { timeout: 12000 });

    outcomes.set(creator, { status: 'confirmed', commercialPassed: true });
  }
  return outcomes;
}
