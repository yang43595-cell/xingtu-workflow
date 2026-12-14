import { creatorLoginError, creatorOrderSpaceFor, isLoggedOutXingtuTab, openOrderSpace } from '../../../../browser.mjs';
import { accountFor, categorySettingsFor, defaultCategory, pricingFor } from '../../../../category.mjs';
const baseApplication = {
  advantage: '1',
  idea: '1',
};
const fields = {
  price: 'input[placeholder="请输入"]',
  advantage: 'input[placeholder="请填写你的合作优势"]',
  idea: 'textarea[placeholder="请填写你的创作思路"]',
};
const contactPrompt = '报名成功！请确认您的联系方式';
const materialAdAgreement = '[role="dialog"][aria-label="素材投广授权协议"]';

export async function confirmMaterialAdAgreement(page, authorized) {
  const visible = await page.evaluate(selector => {
    return Boolean(document.querySelector(selector)?.getClientRects().length);
  }, materialAdAgreement);
  if (!visible) return;
  if (!authorized) throw new Error('星图达人报名需确认「素材投广授权协议」');

  const checkbox = `${materialAdAgreement} input[type="checkbox"]`;
  const agree = `${materialAdAgreement} .btn-agree`;
  const checked = await page.evaluate(selector => document.querySelector(selector)?.checked === true, checkbox);
  if (!checked) await page.click(checkbox, { label: '勾选素材投广授权协议' });
  await page.waitForFunction(({ checkbox, agree }) => {
    const button = document.querySelector(agree);
    return document.querySelector(checkbox)?.checked === true &&
      button?.innerText.trim() === '同意' && !button.disabled && button.getAttribute('aria-disabled') !== 'true';
  }, { checkbox, agree }, { timeout: 10000 });
  await page.click(agree, { label: '同意素材投广授权协议' });
  await page.waitForSelector(materialAdAgreement, { state: 'hidden' });
}

export function enrollmentOpeningTime(value) {
  if (!value) return undefined;
  const [date, hour = '10', minute = '00', second = '00'] = value;
  const stamp = date.split(/[-/.]/).map(part => part.padStart(2, '0')).join('-') +
    'T' + hour.padStart(2, '0') + ':' + minute.padStart(2, '0') + ':' + second.padStart(2, '0');
  const ms = Date.parse(stamp + '+08:00');
  if (!Number.isFinite(ms) || new Date(ms + 8 * 3600_000).toISOString().slice(0, 19) !== stamp) return undefined;
  return ms;
}

async function readTask(page, taskId) {
  return page.evaluate(({ taskId, advantageSelector, priceSelector, agreementSelector }) => {
    const text = document.body.innerText;
    const range = text.match(/一口价范围\s*[￥¥]\s*([\d,.]+)\s*[-–—~～至]\s*[￥¥]?\s*([\d,.]+)/);
    const status = document.querySelector('.status-text')?.innerText.trim() ?? '';
    const disabledPrice = document.querySelector(`${priceSelector}[disabled]`)?.value?.trim();
    return {
      account: document.querySelector('.user-name')?.innerText.trim(),
      title: document.querySelector('.demand-title .demand-name')?.innerText.trim(),
      taskMatches: new RegExp(`任务ID\\s*${taskId}(?!\\d)`).test(text),
      priceRange: range?.slice(1).map(value => Number(value.replaceAll(',', ''))),
      status,
      openingTime: (
        text.match(/(?:报名开始时间|开放报名时间|招募开始时间|报名时间|招募时间)\s*[：:]?\s*(\d{4}[-/.]\d{1,2}[-/.]\d{1,2})\s+(\d{1,2}):(\d{2})(?::(\d{2}))?(?![:\d])/) ??
        text.match(/(?:报名开始时间|开放报名时间|招募开始时间|报名时间|招募时间)\s*[：:]?\s*(\d{4}[-/.]\d{1,2}[-/.]\d{1,2})(?!\s+\d{1,2}:)(?!\d)/)
      )?.slice(1),
      preheating: [...document.querySelectorAll('button, [role="button"]')].some(button =>
        button.getClientRects().length && button.innerText.trim() === '预热中'),
      enrolled: status.includes('已报名') || text.includes('取消报名') && text.includes('查看报名信息') ||
        text.includes('达人报价') && text.includes('请制作视频，交付截止时间'),
      hasSubmittedWork: Boolean(document.querySelector('.video-list .video-info')) ||
        /^(?:客户确认中|结果公示中|视频审核中|平台审核中|审核通过|待客户审核|作品审核中|作品已提交|已完成|已结算|已结束)$/.test(status),
      recruitmentClosed: /招募已结束|报名已截止|已过达人招募时间|任务已结束|任务已终止|任务已取消/.test(text),
      hasApplyButton: [...document.querySelectorAll('button, [role="button"]')].some(button =>
        button.getClientRects().length && button.innerText.trim() === '我要报名'),
      price: Number(
        text.match(/(?:我的报价|报名报价|达人报价|报名价格)\s*[：:]?\s*[￥¥]?\s*(\d+(?:\.\d+)?)(?!\d)/)?.[1] ??
        disabledPrice
      ) || null,
      materialAdAgreementOpen: Boolean(document.querySelector(agreementSelector)?.getClientRects().length),
      formOpen: Boolean(document.querySelector(advantageSelector)?.getClientRects().length),
    };
  }, { taskId, advantageSelector: fields.advantage, priceSelector: fields.price, agreementSelector: materialAdAgreement });
}

async function confirmExistingContact(page) {
  const snapshot = await page.snapshot({ scope: 'full_page' });
  const dialog = snapshot.match(/dialog "报名成功！请确认您的联系方式"\s+\[ref=(\d+)\]/);
  if (!dialog) {
    return;
  }

  const contents = await page.snapshot({ scope: 'subtree', root: `@${dialog[1]}` });
  const confirm = contents.match(/button\s+\[ref=(\d+), loc=role:button\[name="确定"\]\]/);
  if (!confirm) {
    throw new Error(`请在「${contactPrompt}」弹窗核实现有联系方式`);
  }
  await page.click(`@${confirm[1]}`, { label: '确认现有联系方式' });
}

export async function applyAsCreator({ taskId, category = defaultCategory, creator, submit = false, expectedTitle, verifyOnly = false, beforeCommit } = {}, managedTask) {
  if (typeof taskId !== 'string' || !/^\d+$/.test(taskId)) {
    throw new Error('请传入字符串形式的星图任务 ID');
  }
  const application = {
    price: String(pricingFor({ category }).price),
    ...baseApplication,
  };

  const account = managedTask && creator ? { creator } : accountFor({ category });
  creator ??= account.creator;
  const ephemeralName = creatorOrderSpaceFor({ identity: { category }, taskId });
  const task = managedTask ?? await openOrderSpace(ephemeralName, account.space, { create: true });

  try {
    const detailPath = `/sup/creator/submission/detail/${taskId}`;
    const detailPattern = new RegExp(`^https://(?:www\\.)?xingtu\\.cn${detailPath}(?:[?#]|$)`);
    await task.recoverTabs?.(tab => tab.openedBy === 'agent' && (detailPattern.test(tab.url) || isLoggedOutXingtuTab(tab.url)));
    const tabs = await task.tabs();
    const detailTab = tabs.find(tab => detailPattern.test(tab.url));
    const taskListTab = tabs.find(tab =>
      tab.url === 'about:blank' ||
      isLoggedOutXingtuTab(tab.url) ||
      ['任务大厅 - 巨量星图', '任务列表 - 巨量星图'].includes(tab.title) &&
      /^https:\/\/(?:www\.)?xingtu\.cn\/sup\/creator\//.test(tab.url));
    const tab = detailTab ?? taskListTab;
    const page = !tab ? await task.newPage() :
      tab.label ? task.page(tab.label) : await task.adopt(tab.page);
    if (!detailTab) {
      const url = new URL(detailPath, 'https://www.xingtu.cn');
      url.search = new URLSearchParams({
        task_id: taskId,
        match_spu_id: taskId,
        match_spu_type: '1',
        front_source: 'pc_task_center',
      });
      try {
        await page.goto(url.href);
      } catch (error) {
        if (!/goto timed out.*waiting for load/i.test(error?.message ?? '')) throw error;
      }
    }

    if (typeof page.url === 'function' && isLoggedOutXingtuTab(await page.url())) {
      throw creatorLoginError(creator, '巨量星图');
    }
    try {
      await page.waitForSelector('.demand-title .demand-name', { state: 'visible' });
      await page.waitForFunction(() => {
        const text = document.body.innerText;
        return Boolean(document.querySelector('.user-name')?.innerText.trim() &&
          document.querySelector('.demand-title .demand-name')?.innerText.trim() &&
          /任务ID\s*\d{8,}/.test(text) && /一口价范围\s*[￥¥]/.test(text));
      }, undefined, { timeout: 30000 });
    } catch (error) {
      if (typeof page.url === 'function' && isLoggedOutXingtuTab(await page.url())) {
        throw creatorLoginError(creator, '巨量星图');
      }
      throw error;
    }
    const current = await readTask(page, taskId);
    const url = await page.url();
    if (!detailPattern.test(url) || !current.taskMatches || !current.title ||
        current.account !== creator || expectedTitle && current.title !== expectedTitle) {
      throw new Error('页面的任务或达人账号与本次报名不一致');
    }

    const result = { taskId, title: current.title, creator, url };
    if (current.enrolled) {
      let price = current.price;
      if (!price && verifyOnly) {
        const details = (await page.snapshot({ scope: 'full_page' })).includes('查看报名信息');
        if (details) {
          await page.click('text="查看报名信息"', { label: '回读实际报名价格' });
          if (typeof page.waitForFunction === 'function') {
            await page.waitForFunction(selector => {
              const input = document.querySelector(`${selector}[disabled]`);
              return Boolean(input?.value || /(?:我的报价|报名报价|达人报价|报名价格)\s*[：:]?\s*[￥¥]?\s*\d+/.test(document.body.innerText));
            }, fields.price, { timeout: 5000 }).catch(() => {});
          }
          price = (await readTask(page, taskId)).price;
        }
      }
      return { ...result, outcome: 'already-applied', status: current.status || '已报名', price };
    }
    if (current.preheating) {
      return { ...result, outcome: 'preheating', status: '预热中', opensAt: enrollmentOpeningTime(current.openingTime) };
    }
    if (verifyOnly) return { ...result, outcome: 'unverified', status: '待核实' };
    if (!current.formOpen && !current.hasApplyButton) {
      if (current.hasSubmittedWork) {
        throw new Error('当前达人在该星图任务下已有进行中或已提交作品，请核对是否重复使用任务 ID');
      }
      if (current.recruitmentClosed) {
        throw new Error('平台提示已过达人招募时间，无法报名');
      }
    }

    const [minimum, maximum] = current.priceRange ?? [];
    const price = Number(application.price);
    if (!(minimum <= price && price <= maximum)) {
      throw new Error(`无法核实任务的一口价范围支持 ${price} 元报名`);
    }

    if (!current.formOpen && !current.materialAdAgreementOpen) {
      await page.click('loc=role:button[name="我要报名"]', { label: '打开报名表单' });
      await page.waitForFunction(({ agreement, field }) => {
        return [agreement, field].some(selector => document.querySelector(selector)?.getClientRects().length);
      }, { agreement: materialAdAgreement, field: fields.advantage }, { timeout: 15000 });
    }
    const settings = categorySettingsFor(category);
    await confirmMaterialAdAgreement(page, submit === true &&
      settings.acceptMaterialAdAgreement === true && settings.creator === current.account);
    for (const [field, selector] of Object.entries(fields)) {
      await page.waitForSelector(selector, { state: 'visible' });
      await page.fill(selector, application[field]);
    }
    const verified = await page.evaluate(({ fields, application }) => {
      return Object.entries(fields).every(([field, selector]) => {
        return document.querySelector(selector)?.value === application[field];
      });
    }, { fields, application });
    if (!verified) {
      throw new Error('报名字段回读与固定值不一致');
    }
    if (submit !== true) {
      return { ...result, outcome: 'prepared', application };
    }

    if (!detailPattern.test(await page.url())) {
      throw new Error('提交前页面已离开目标任务');
    }
    try {
      if (beforeCommit) await beforeCommit();
      await page.click('loc=role:button[name="立即报名"]', { label: '提交达人报名' });
      await page.waitForFunction(prompt => {
        return document.body.innerText.includes(prompt) ||
          document.querySelector('.status-text')?.innerText.includes('已报名');
      }, contactPrompt, { timeout: 10000 });
      await confirmExistingContact(page);
      await page.waitForFunction(() => {
        return document.querySelector('.status-text')?.innerText.includes('已报名') ||
          document.body.innerText.includes('取消报名') && document.body.innerText.includes('查看报名信息');
      }, undefined, { timeout: 10000 });
    } catch (error) {
      throw new Error('请先在当前任务详情核查报名状态，再决定是否重试', { cause: error });
    }
    const completed = await readTask(page, taskId);
    return { ...result, outcome: 'applied', application, price: Number(application.price), status: completed.status || '已报名' };
  } finally {
    if (!managedTask) await task.handOff();
  }
}
