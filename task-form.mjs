import { ensureCustomerSession, hasPath, taskListPath, xingtuOrigin } from './browser.mjs';
import { brandName, categoryOf, categoryTaskTitle, pricingFor, qianchuanAccountsFor, templateFor } from './category.mjs';
import { readRegistration } from './registration.mjs';

function validationError(message) {
  return Object.assign(new Error(message), { code: 'XINGTU_FORM_VALIDATION' });
}

const qianchuanField = 'css:.el-form-item:has(> label[for="syncToOceanengineForm.qianchuan.advertiser_ids"])';
const qianchuanInput = qianchuanField + ' input:not([disabled]):not([readonly]), .el-form-item:has(> label[for="syncToOceanengineForm.qianchuan.advertiser_ids"]) textarea:not([disabled]):not([readonly]), .el-form-item:has(> label[for="syncToOceanengineForm.qianchuan.advertiser_ids"]) [contenteditable="true"]';

function readQianchuanAccounts() {
  const text = element => element.innerText?.trim() ?? '';
  const visible = element => element.getClientRects().length > 0;
  const labels = [...document.querySelectorAll('label,div,span')].filter(element =>
    visible(element) && text(element) === '巨量千川账户ID' &&
    ![...element.children].some(child => text(child) === '巨量千川账户ID'));
  if (labels.length !== 1) return null;
  for (let section = labels[0].parentElement; section; section = section.parentElement) {
    const count = text(section).match(/已添加\s*[（(]\s*(\d+)\s*\/\s*500\s*[)）]/);
    if (!count) continue;
    const inputs = [...section.querySelectorAll('input, textarea, [contenteditable="true"]')].filter(visible);
    if (!inputs.length) continue;
    const entered = [...text(section).split(/\s+/), ...inputs.flatMap(input => (input.value ?? text(input)).split(/\s+/))];
    const ids = [...new Set(entered.filter(value => /^\d{10,30}$/.test(value)))];
    const editor = inputs.at(-1);
    const multilineValue = editor.matches('textarea, [contenteditable="true"]') ? (editor.value ?? text(editor)) : undefined;
    return { count: Number(count[1]), ids, multilineValue };
  }
  return null;
}

function matchesAccounts(state, expected) {
  return state?.count === expected.length && state.ids.length === expected.length &&
    expected.every(id => state.ids.includes(id));
}

export async function verifyQianchuanAccounts(page, expectedAccounts = qianchuanAccountsFor()) {
  if (!matchesAccounts(await page.evaluate(readQianchuanAccounts), expectedAccounts)) {
    throw validationError('巨量千川账户 ID 与本次配置的名单不一致');
  }
}

// This field accepts one ID per line. Commit each entry as the page instructs.
export async function fillQianchuanAccounts(page, expectedAccounts = qianchuanAccountsFor()) {
  await page.waitForSelector(qianchuanField, { state: 'visible', timeout: 10000 });
  let state = await page.evaluate(readQianchuanAccounts);
  if (!state) throw validationError('未读到巨量千川账户 ID 列表');
  if (matchesAccounts(state, expectedAccounts)) return;
  if (state.count !== state.ids.length || state.ids.some(id => !expectedAccounts.includes(id))) {
    await page.click(qianchuanField + ' button',
      { label: '清空模板千川账户' });
    state = await page.evaluate(readQianchuanAccounts);
    if (!matchesAccounts(state, [])) throw validationError('千川账户列表清空后未回读为空');
  }
  const missing = expectedAccounts.filter(id => !state.ids.includes(id));
  if (missing.length > 1 && typeof state.multilineValue === 'string') {
    const input = qianchuanInput + ' >> nth=-1';
    const value = state.multilineValue.trim();
    await page.fill(input, [value, ...missing].filter(Boolean).join('\n'));
    let next = await page.evaluate(readQianchuanAccounts);
    if (next && next.count < expectedAccounts.length) {
      await page.press(input, 'Enter');
      next = await page.evaluate(readQianchuanAccounts);
    }
    if (matchesAccounts(next, expectedAccounts)) return;
    if (next) state = next;
  }
  for (const id of expectedAccounts) {
    if (state.ids.includes(id)) continue;
    const input = qianchuanInput + ' >> nth=-1';
    const value = state.multilineValue?.trim();
    await page.fill(input, value ? `${value}\n${id}` : id);
    const typed = await page.evaluate(readQianchuanAccounts);
    if (typed?.count === state.count) await page.press(input, 'Enter');
    const next = await page.evaluate(readQianchuanAccounts);
    if (!matchesAccounts(next, [...state.ids, id])) throw validationError(`千川账户 ${id} 未通过添加回读`);
    state = next;
  }
  await verifyQianchuanAccounts(page, expectedAccounts);
}

export async function prepareTaskForm(task, options = {}) {
  const startedAt = performance.now();
  const o = { ...options };
  const milliseconds = (from, to) => Math.round(to - from);

  let registration;
  if (!o.name) {
    const records = readRegistration(o.sheetId);
    if (o.registrationRow !== undefined && (!Number.isInteger(o.registrationRow) || o.registrationRow < 2)) {
      throw new Error('验收行号须从第 2 行起');
    }
    registration = o.registrationRow === undefined
      ? records.find(row => !row.status && row.publicationMode === '创建星图')
      : records.find(row => row.row === o.registrationRow);
    if (!registration) throw new Error('登记表没有可用于填写的名称');
    if (registration.publicationMode !== '创建星图') throw new Error('该行请使用「已有星图」派单入口或补齐发布形式');
    o.name = categoryTaskTitle(registration);
    o.category = categoryOf(registration);
  }
  const sourceReadMs = registration ? milliseconds(startedAt, performance.now()) : null;
  const shanghaiToday = () => new Intl.DateTimeFormat('sv-SE', { timeZone: 'Asia/Shanghai' }).format();
  o.startDate ??= shanghaiToday();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(o.startDate)) throw new Error('报名开始日期须填写 YYYY-MM-DD 日期');
  const start = new Date(`${o.startDate}T00:00:00Z`);
  if (!Number.isFinite(start.getTime()) || start.toISOString().slice(0, 10) !== o.startDate) throw new Error('报名开始日期无效');
  o.endDate ??= new Date(start.getTime() + 6 * 86400000).toISOString().slice(0, 10);
  const category = categoryOf(o);
  const template = templateFor(o);
  if (!o.name?.startsWith(category + '-') || o.name === category + '-' || o.name.length > 50) {
    throw new Error(`任务名称须以「${category}-」开头，并包含名称后缀，最多 50 字`);
  }
  for (const date of [o.startDate, o.endDate]) {
    const parsed = new Date(`${date}T00:00:00Z`);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || !Number.isFinite(parsed.getTime()) || parsed.toISOString().slice(0, 10) !== date) {
      throw new Error('报名日期须填写有效的 YYYY-MM-DD 日期');
    }
  }
  if (o.startDate > o.endDate) throw new Error('报名结束日期不能早于开始日期');

  const t0 = performance.now();
  const page = o.formPage ?? await task.newPage();
  let t1;
  let stage = `打开${category}旧任务`;
  const fail = message => { throw validationError(message); };
  const ref = (snapshot, pattern) => {
    const match = snapshot.match(pattern);
    if (!match) fail(`Missing field: ${pattern}`);
    return '@' + match[1];
  };

  async function checkChoice(label, enabled) {
    const readState = text => {
      const label = [...document.querySelectorAll('label')].find(candidate => candidate.innerText.trim().includes(text));
      return label ? label.classList.contains('is-checked') || label.querySelector('input')?.checked === true || label.getAttribute('aria-checked') === 'true' : null;
    };
    const checked = await page.evaluate(readState, label);
    if (checked === null) fail(`未找到选项：${label}`);
    if (checked !== enabled) await page.click(`css=label:has-text("${label}")`, { label: `设置${label}` });
    if ((await page.evaluate(readState, label)) !== enabled) fail(`选项状态不符：${label}`);
  }

  const datePicker = '.el-date-range-picker:not([style*="display: none"])';
  async function chooseDate(date) {
    const [year, month, day] = date.split('-').map(Number);
    const monthIndex = year * 12 + month;
    for (let attempt = 0; attempt < 4; attempt++) {
      const months = await page.evaluate(selector => {
        const popup = [...document.querySelectorAll(selector)].find(node => node.getClientRects().length);
        return [...(popup?.querySelectorAll('.el-date-range-picker__header') ?? [])].map(header => {
          const match = header.innerText.match(/(\d{4})\D+(\d{1,2})/);
          return match ? Number(match[1]) * 12 + Number(match[2]) : null;
        });
      }, datePicker);
      const index = months.indexOf(monthIndex);
      if (index >= 0) {
        const side = index === 0 ? 'is-left' : 'is-right';
        const cell = `xpath=//div[contains(@class,"el-date-range-picker__content") and contains(@class,"${side}")]//table[contains(@class,"el-date-table")]//td[normalize-space(.)="${day}" and contains(@class,"available") and not(contains(@class,"disabled"))]`;
        await page.click(cell, { label: `选择${date}` });
        return;
      }
      if (!months[0]) fail('报名日历未显示月份');
      const arrow = monthIndex < months[0] ? 'left' : 'right';
      await page.click(`${datePicker} button.el-icon-arrow-${arrow}`, { label: '切换日历月份' });
    }
    fail(`报名日历未能定位日期：${date}`);
  }
  try {
    const search = 'input[placeholder="请输入任务ID/名称"]';
    const canReuseLoadedList = Boolean(o.alreadyOnTaskList && (typeof page.url !== 'function' ||
      hasPath(await page.url(), xingtuOrigin, taskListPath)));
    if (canReuseLoadedList) {
      await page.fill(search, '');
    } else {
      try {
        await page.goto('https://www.xingtu.cn/ad/creator/user/task/management');
      } catch (error) {
        if (!/goto timed out.*waiting for load/i.test(error?.message ?? '')) throw error;
      }
      await ensureCustomerSession(page, 'https://www.xingtu.cn/ad/creator/user/task/management');
      await page.waitForSelector(search, { state: 'visible', timeout: 15000 });
      await page.waitForFunction(() => /任务ID\s*[：:]\s*\d+|暂无任务/.test(document.body.textContent || document.body.innerText), undefined, { timeout: 15000 });
      if (await page.evaluate(() => {
        const text = document.body?.innerText ?? '';
        return text.includes('权限不足，请切换身份') || text.includes('尚未完成全部资质认证');
      })) {
        await ensureCustomerSession(page, 'https://www.xingtu.cn/ad/creator/user/task/management');
        await page.waitForSelector(search, { state: 'visible', timeout: 15000 });
        await page.waitForFunction(() => /任务ID\s*[：:]\s*\d+|暂无任务/.test(document.body.textContent || document.body.innerText), undefined, { timeout: 15000 });
      }
    }
    let foundTemplate = false;
    for (let searchAttempt = 0; searchAttempt < 2 && !foundTemplate; searchAttempt++) {
      if (searchAttempt > 0) await page.fill(search, '');
      await page.fill(search, template.templateId);
      await page.press(search, 'Enter');
      if (typeof page.evaluate === 'function') {
        await page.evaluate(() => {
          const input = document.querySelector('input[placeholder="请输入任务ID/名称"]');
          input?.parentElement?.querySelector('.i-icon-xt-icon-search-plus')?.click();
        });
      }
      try {
        await page.waitForFunction(name => (document.body.textContent || document.body.innerText).includes(name), template.templateName, { timeout: 12000 });
        foundTemplate = true;
      } catch (error) {
        if (searchAttempt === 1 || !/timed out/i.test(error.message)) throw error;
      }
    }
    const clickedClone = typeof page.evaluate === 'function' && await page.evaluate(name => {
      const fixedRows = [...document.querySelectorAll('.el-table__fixed-right tr.el-table__row, .el-table__body-wrapper tr.el-table__row')];
      const btns = fixedRows.flatMap(tr => [...tr.querySelectorAll('button')].filter(b => b.textContent?.trim() === '再来一单' && b.getClientRects().length > 0));
      if (btns.length >= 1) {
        btns[0].click();
        return true;
      }
      return Boolean(name && false);
    }, template.templateName);
    if (!clickedClone) await page.click('text=再来一单');
    await page.waitForURL('**/recruit-form**');
    await page.waitForSelector('input[placeholder="请输入本次预算金额，仅支持输入整数"]');
    const templateNotes = await page.evaluate(() => [...document.querySelectorAll('textarea')].map(field => field.value));
    t1 = performance.now();
    stage = '填写任务基本信息';
    const pricing = pricingFor({ category });
    const budgetStr = String(pricing.budget);
    const serviceFee = Math.round(pricing.budget * 0.05);
    const totalAmount = pricing.budget + serviceFee;
    const formatMoney = num => num.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
    const budgetFormatted = formatMoney(pricing.budget);
    const feeFormatted = formatMoney(serviceFee);
    const totalFormatted = formatMoney(totalAmount);

    let s = await page.snapshot({scope:'full_page'});
    const name1 = ref(s, /任务名称（自己看）[\s\S]*?textbox \[ref=(\d+)/);
    const name2 = ref(s, /达人侧任务名称（达人看）[\s\S]*?textbox \[ref=(\d+)/);
    const budget = 'input[placeholder="请输入本次预算金额，仅支持输入整数"]';
    if (await page.evaluate(selector => document.querySelector(selector)?.value, budget) !== budgetStr) {
      await page.fill(budget, budgetStr);
    }
    await page.fill(name1,o.name); await page.fill(name2,o.name);
    const ip = 'input[placeholder="请选择IP活动"]';
    if (!(await page.evaluate(selector => document.querySelector(selector)?.value === '不关联IP', ip))) {
      await page.click(ip);
      await page.click('text="不关联IP"');
    }
    stage = '关闭平台派单';
    const dispatch = '#select-author .xt-switch';
    await page.waitForSelector(dispatch, { timeout: 3500 });
    if (await page.evaluate(selector => document.querySelector(selector)?.classList.contains('xt-switch--checked'), dispatch)) {
      await page.click(dispatch, { label: '关闭平台派单' });
    }
    await page.waitForFunction(selector => {
      const control = document.querySelector(selector);
      return control && !control.classList.contains('xt-switch--checked') && control.parentElement.textContent.includes('未开启平台派单');
    }, dispatch, { timeout: 3500 });

    stage = '设置报名日期';
    const readDates = () => ['开始日期', '结束日期'].map(label => document.querySelector(`input[placeholder="${label}"]`)?.value);
    if (JSON.stringify(await page.evaluate(readDates)) !== JSON.stringify([o.startDate, o.endDate])) {
      const calendarIcon = await page.evaluate(() => {
        const field = document.querySelector('.xt-date-range-picker__reference');
        if (!field) return null;
        field.scrollIntoView({ block: 'center', behavior: 'instant' });
        const bounds = field.getBoundingClientRect();
        return { x: bounds.right - 15, y: bounds.top + bounds.height / 2 };
      });
      if (!calendarIcon) fail('没有找到报名日期控件');
      await page.mouse.click(calendarIcon.x, calendarIcon.y, { label: '打开报名日期选择' });
      await page.waitForSelector(`${datePicker} .el-date-table`, { timeout: 3500 });
      await chooseDate(o.startDate);
      await chooseDate(o.endDate);
    }
    const verifiedDates = await page.evaluate(readDates);
    if (verifiedDates[0] !== o.startDate || verifiedDates[1] !== o.endDate) fail(`报名日期回读不符：${verifiedDates.join(' 至 ')}`);

    stage = '设置视频投放选项';
    await checkChoice('用于原视频投放', false);
    await checkChoice('用于视频素材投放', true);
    await checkChoice('用于品牌直播间引流投放', true);

    stage = '填写和核对巨量千川账户';
    await fillQianchuanAccounts(page, qianchuanAccountsFor({ category }));

    stage = '核对模板与费用';
    await page.waitForFunction(({ budgetFormatted, feeFormatted, totalFormatted }) => {
      const text = document.body.innerText;
      const esc = value => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      return new RegExp(`任务金额\\s*[￥¥]?\\s*${esc(budgetFormatted)}`).test(text) &&
        new RegExp(`平台服务费\\s*[￥¥]?\\s*${esc(feeFormatted)}`).test(text) &&
        new RegExp(`总计\\s*[￥¥]?\\s*${esc(totalFormatted)}`).test(text);
    }, { budgetFormatted, feeFormatted, totalFormatted }, { timeout: 15000 });
    const checks=['不关联IP','未开启平台派单',budgetFormatted,feeFormatted,totalFormatted,
      ...(brandName ? [brandName] : []),...(template.requiredIds ?? []),'按一口价结算','自助招募'];
    const missingInDom = await page.evaluate(values => {
      const combined = `${document.body?.innerText ?? ''}\n${[...document.querySelectorAll('input, textarea')].map(el => el.value ?? '').join('\n')}`;
      return values.filter(value => !combined.includes(value));
    }, checks);
    if (missingInDom.length) {
      s = await page.snapshot({ scope: 'full_page' });
      for (const value of missingInDom) if (!s.includes(value)) fail(`Verification failed: ${value}`);
    }
    await checkChoice('由自己确认', true);
    const has180 = await page.evaluate(() => [...document.querySelectorAll('label')].some(e => e.innerText.trim().includes('180天')));
    if (!has180) {
      const choices = await page.snapshot({ scope: 'full_page' });
      const section = choices.match(/期望作品保留时长"[\s\S]*?(?=text "示例视频")/)?.[0];
      const custom = section?.match(/checkbox \[ref=(\d+)\][^\n]*\n\s*checkbox \[ref=\d+\][^\n]*\n\s*container \[ref=\d+\][^\n]*\n\s*text "自定义"/);
      if (!custom) fail('未找到作品保留时长的自定义选项');
      await page.click(`@${custom[1]}`, { label: '设置作品保留时长' });
      const popup = await page.snapshot();
      const number = popup.match(/spinbutton \[ref=(\d+)/);
      const confirm = popup.match(/button \[ref=(\d+)[^\n]*name="确定"/);
      if (!number || !confirm) fail('未找到自定义保留时长输入框');
      await page.fill(`@${number[1]}`, '180');
      await page.click(`@${confirm[1]}`, { label: '确认保留180天' });
    }
    await checkChoice('180天', true);
    // Read state from actual form controls, with labels resolved from their visible parents.
    const states=await page.evaluate(({name, price, maxPrice})=>{
      const inputs = [...document.querySelectorAll('input')];
      const notes = [...document.querySelectorAll('textarea')].map(e=>e.value);
      const switches=[...document.querySelectorAll('[role=switch]')].map(e=>e.getAttribute('aria-checked'));
      return {
        taskNameCount: inputs.filter(input => input.value === name).length,
        budget: inputs.find(input => input.placeholder.includes('请输入本次预算金额'))?.value,
        quotedPrices: [price, maxPrice].map(p => inputs.some(input => input.value === String(p))),
        ip: document.querySelector('.ip-activity-selector .xt-select__selection .xt-select__label')?.textContent.trim(),
        notes,
        taskRequirements: notes.filter(value=>value==='1').length,
        productIntroduction: notes.includes('11'),
        switches,
      };
    }, { name: o.name, price: pricing.price, maxPrice: pricing.maxPrice });
    if (states.taskNameCount !== 2 || states.budget !== budgetStr || !states.quotedPrices.every(Boolean)) fail('任务名称或金额回读不符');
    const notesMatch = template.strictPolishNotes ? states.taskRequirements === 2 && states.productIntroduction :
      JSON.stringify(states.notes) === JSON.stringify(templateNotes);
    delete states.notes;
    if (states.ip !== '不关联IP' || !notesMatch) fail('IP、制作要求或产品介绍回读不符');
    if (states.switches.length !== 2 || states.switches.some(value => value !== 'true')) fail('视频推送开关回读不符');
    states.dates = verifiedDates;
    const t2=performance.now();
    await page.click('loc=role:link[name="费用明细"]');
    const orderKey = new URL(await page.url()).searchParams.get('order_key');
    return {status:'prepared',name:o.name,spaceId:task.spaceId,page:page.label,orderKey,registrationRow:registration?.row ?? o.registrationRow,sourceReadMs,lookupMs:milliseconds(t0,t1),fillAndVerifyMs:milliseconds(t1,t2),browserMs:milliseconds(t0,t2),totalMs:milliseconds(startedAt,performance.now()),states};
  } catch(e) {
    console.error(JSON.stringify({status:'failed',spaceId:task.spaceId,page:page.label,stage,lookupMs:t1 === undefined ? null : milliseconds(t0,t1),elapsedMs:milliseconds(t0,performance.now()),error:String(e)}));
    // This page was created by this attempt. No publish action is performed
    // here; a failed automatic fill can be rebuilt from the original row.
    if (o.discardFailedForm && !/user control|control.*user|hand.?off/i.test(String(e))) {
      await page.close().catch(error => console.warn('本次失败表单未关闭：', error.message));
    }
    throw e;
  }
}
