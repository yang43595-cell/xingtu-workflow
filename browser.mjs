import { createHash } from 'node:crypto';
import { getBrandConfig } from './config/brand.mjs';
import { categorySettingsFor, defaultCategory } from './category.mjs';

const initialBrand = getBrandConfig();
export const customerSpace = initialBrand.customer?.space || '星图角色接入';
const customerSpaceLabel = initialBrand.customer?.profileName || customerSpace;

function getCustomerSpaceAliases(currentBrand = getBrandConfig()) {
  return new Set([
    currentBrand.customer?.space || customerSpace,
    ...(currentBrand.customer?.aliases ?? []),
  ].filter(Boolean));
}

function configuredProfileSelector(spaceName) {
  const currentBrand = getBrandConfig();
  if (getCustomerSpaceAliases(currentBrand).has(spaceName)) {
    return currentBrand.customer?.profileSelector ?? currentBrand.customer?.profileId ?? currentBrand.customer?.profileName ?? spaceName;
  }
  for (const item of Object.values(currentBrand.categories ?? {})) {
    if (item && typeof item === 'object' && item.space === spaceName) {
      if (item.profileId) return item.profileId;
      if (item.profileName) return item.profileName;
    }
  }
  return undefined;
}

function orderTag(record) {
  const identity = record?.identity ?? record ?? {};
  const category = identity.category ?? defaultCategory;
  const sheet = identity.sheetId ? `${identity.sheetId}-` : '';
  const videoId = identity.videoId !== undefined && identity.videoId !== null ? String(identity.videoId).trim() : '';
  const taskId = String(record?.taskId ?? identity.taskId ?? '').trim();
  const row = record?.row ?? identity.row ?? identity.registrationRow;
  const key = videoId || (taskId ? `任务${taskId}` : row ? `第${row}行` : '临时');
  return `${category}-${sheet}${key}`;
}

export function customerOrderSpaceFor(record) {
  const saved = record?.receipts?.['form-ready']?.customerSpace;
  if (saved && saved.startsWith('星图客户-')) return saved;
  return `星图客户-${orderTag(record)}`;
}

export function creatorOrderSpaceFor(record) {
  const attempt = record?.pending?.attempt;
  const history = record?.retryChecks?.filter(item => item.stage === 'video-ready').at(-1);
  const saved = attempt?.postingSpace ?? history?.attempt?.postingSpace ??
    record?.receipts?.['video-ready']?.postingSpace ?? record?.postingSpace;
  if (saved && /^(?:星图达人|星图投稿)-/.test(saved)) return saved;
  return `星图达人-${orderTag(record)}`;
}

export const sourceSpace = '红魔方取材';
export const redMagicOrigin = 'https://rsspro.xmpaohong.com';
export const redMagicListPath = '/rss/hmf/videoList';
export const redMagicDetailPath = '/rss/hmf/videoDetail';
const creatorName = categorySettingsFor(defaultCategory).creator ?? '';
export const xingtuOrigin = 'https://www.xingtu.cn';
export const taskListPath = '/ad/creator/user/task/management';
export const customerDetailPath = '/ad/creator/recruitment/detail/';
export const creatorDetailPath = '/sup/creator/submission/detail/';
export const visible = { state: 'visible', timeout: 15000 };

export function check(condition, message) {
  if (!condition) throw new Error(message);
}

export const button = name => `loc=role:button[name=${JSON.stringify(name)}]`;
export const exactText = value => `text=${JSON.stringify(value)}`;
export const snapshot = page => page.snapshot({ scope: 'full_page' });

export function hasPath(value, origin, path) {
  const url = URL.parse(value);
  return url?.origin === origin && url.pathname === path;
}

export function submissionUrl(taskId) {
  const url = new URL(creatorDetailPath + taskId, xingtuOrigin);
  url.search = new URLSearchParams({ task_id: taskId, match_spu_id: taskId, match_spu_type: '1', front_source: 'pc_task_center' });
  return url;
}

export async function attachSpace(name) {
  const entry = (await listTaskSpaces()).find(space => space.name === name);
  check(entry && ['agent', 'agentDelegatedToUser'].includes(entry.ownership), `当前无法接入已有的「${name}」空间`);
  return entry.ownership === 'agentDelegatedToUser' ? takeOverTaskSpace(entry.id) : taskSpace(entry.id);
}

// Parent space or persisted Ego profile owns the login session. Each order runs in its own ephemeral space.
export async function openOrderSpace(name, parentSpaceName, { create = true } = {},
  api = {
    list: listTaskSpaces,
    open: taskSpace,
    resume: takeOverTaskSpace,
    profiles: typeof listProfiles === 'function' ? listProfiles : (typeof profiles === 'function' ? profiles : undefined),
  }) {
  const entries = await api.list();
  const aliases = getCustomerSpaceAliases();
  const isCustomerParent = aliases.has(parentSpaceName);
  const parents = entries.filter(entry => isCustomerParent ? aliases.has(entry.name) : entry.name === parentSpaceName);
  const openProfiles = [...new Set(parents.map(entry => entry.profileId).filter(Boolean))];
  check(openProfiles.length <= 1 && (parents.length === 0 || openProfiles.length === 1),
    `无法唯一确定「${parentSpaceName}」空间的登录配置`);
  let [profileId] = openProfiles;
  if (!profileId && typeof api.profiles === 'function') {
    const selector = configuredProfileSelector(isCustomerParent ? customerSpace : parentSpaceName);
    if (selector) {
      const listed = await api.profiles();
      const profileList = Array.isArray(listed) ? listed : listed?.profiles ?? [];
      const matched = profileList.filter(item => item?.id === selector || item?.name === selector);
      if (matched.length === 1 && matched[0].id) profileId = matched[0].id;
    }
  }
  check(profileId, `无法唯一确定「${parentSpaceName}」空间的登录配置`);
  const isEphemeralOrder = /^(?:星图客户|星图达人|星图投稿|星图巡检)-/.test(name);
  let targetName = name;
  let matches = entries.filter(entry => entry.name === targetName);
  if (create && isEphemeralOrder && matches.length === 1 && matches[0].ownership === 'user') {
    for (let suffix = 2; suffix <= 9; suffix++) {
      const candidateName = `${name}-${suffix}`;
      const candidateMatches = entries.filter(entry => entry.name === candidateName);
      if (!candidateMatches.length || candidateMatches.every(entry => entry.ownership !== 'user')) {
        targetName = candidateName;
        matches = candidateMatches;
        break;
      }
    }
  }
  if (!matches.length) {
    check(create, `原单临时空间「${targetName}」已不存在，请核对原单页面`);
    return api.open(targetName, { profileId });
  }
  const [entry] = matches;
  check(matches.length === 1 && entry.profileId === profileId, `临时空间「${targetName}」与角色登录配置不符`);
  check(['agent', 'agentDelegatedToUser'].includes(entry.ownership), `临时空间「${targetName}」正由用户控制`);
  return entry.ownership === 'agentDelegatedToUser' ? api.resume(entry.id) : api.open(entry.id);
}

export function openPostingSpace(name, creatorSpaceName, { create = false } = {}, api) {
  return openOrderSpace(name, creatorSpaceName, { create }, api);
}

export async function withOrderSpace(name, parentSpaceName, run) {
  const task = await openOrderSpace(name, parentSpaceName, { create: true });
  let workError;
  try {
    return await run(task);
  } catch (error) {
    workError = error;
    throw error;
  } finally {
    try {
      await task.handOff();
    } catch (error) {
      if (!workError) throw error;
    }
  }
}

export async function withSpace(name, run) {
  const task = await attachSpace(name);
  let workError;
  try {
    return await run(task);
  } catch (error) {
    workError = error;
    throw error;
  } finally {
    try {
      await task.handOff();
    } catch (error) {
      if (!workError) throw error;
    }
  }
}

export const customerConcurrencyLimit = 3;
export const uploadConcurrencyLimit = 6;
export const defaultCreatorPublishIntervalMs = 3000;

export function createBrowserSession(attach = attachSpace, prepare, {
  customerLimit = customerConcurrencyLimit,
  uploadLimit = uploadConcurrencyLimit,
  publishIntervalMs = defaultCreatorPublishIntervalMs,
  wait = ms => new Promise(resolve => setTimeout(resolve, ms)),
  now = Date.now,
} = {}) {
  const spaces = new Map();
  const taskActions = new Map();
  const creatorPublishes = new Map();
  const lastCreatorPublishAt = new Map();
  // Cap concurrent operations on the shared Xingtu customer account and concurrent large video uploads.
  function createSemaphore(limit) {
    let active = 0;
    const waiting = [];
    return async () => {
      if (active < limit) active++;
      else await new Promise(resolve => waiting.push(resolve));
      let released = false;
      return () => {
        if (released) return;
        released = true;
        if (waiting.length) waiting.shift()();
        else active--;
      };
    };
  }
  const acquireCustomerSlot = createSemaphore(customerLimit);
  const acquireUploadSlot = createSemaphore(uploadLimit);

  async function serializeByKey(map, key, action) {
    if (!key) return action();
    const previous = map.get(key) ?? Promise.resolve();
    const current = previous.then(action);
    const complete = current.catch(() => {});
    map.set(key, complete);
    try {
      return await current;
    } finally {
      if (map.get(key) === complete) map.delete(key);
    }
  }

  return {
    acquireCustomerSlot,
    acquireUploadSlot,
    async space(name) {
      if (!spaces.has(name)) {
        const opening = Promise.resolve().then(() => attach(name)).then(async task => {
          if (prepare) await prepare(task, name);
          return task;
        }).catch(error => {
          spaces.delete(name);
          throw error;
        });
        spaces.set(name, opening);
      }
      return spaces.get(name);
    },
    withTask(taskId, action) {
      return serializeByKey(taskActions, taskId, action);
    },
    withCreatorPublish(creator, action) {
      return serializeByKey(creatorPublishes, creator, async () => {
        if (creator && publishIntervalMs > 0 && lastCreatorPublishAt.has(creator)) {
          const elapsed = now() - lastCreatorPublishAt.get(creator);
          if (elapsed < publishIntervalMs) await wait(publishIntervalMs - elapsed);
        }
        if (creator) lastCreatorPublishAt.set(creator, now());
        return action();
      });
    },
    async handOff() {
      const attached = await Promise.allSettled(spaces.values());
      if (prepare) {
        for (const [name, opening] of spaces) {
          const task = await opening.catch(() => null);
          if (task) await prepare(task, name);
        }
      }
      const handed = await Promise.allSettled(attached.filter(result => result.status === 'fulfilled')
        .map(({ value: task }) => task.handOff()));
      // A space already handed back to the user needs no further cleanup here.
      const failed = handed.find(result => result.status === 'rejected' &&
        !/Control of this task space is with the user|The task is under user control/.test(result.reason?.message ?? ''));
      if (failed) throw failed.reason;
    },
  };
}

function hasNoOpenForm(page) {
  return page.evaluate(() => {
    const visible = element => {
      const style = getComputedStyle(element);
      return style.display !== 'none' && style.visibility !== 'hidden' && element.getClientRects().length > 0;
    };
    const controls = [...document.querySelectorAll('dialog, [role="dialog"], .el-dialog, textarea, input:not([type="hidden"]), select, [contenteditable="true"]')];
    return !controls.some(element => {
      if (!visible(element) || element.disabled || element.readOnly) return false;
      // The customer roster remains a read-only task view with its filters visible.
      if (element.matches('input[placeholder="点击输入星图ID"]') ||
          element.matches('input[type="checkbox"]') && element.closest('label')?.innerText.trim() === '只看未下单的达人') return false;
      return true;
    });
  }).catch(() => false);
}

export async function draftFingerprint(page) {
  const fields = await page.evaluate(() => {
    const controls = [...document.querySelectorAll(
      'input:not([type=hidden]), textarea, select, [contenteditable=true], [role=switch], [role=radio], [role=checkbox], [aria-selected], .xt-select__label'
    )].map(el => [el.tagName, el.type, el.placeholder, el.value, el.checked, el.getAttribute('aria-checked'),
      el.getAttribute('aria-selected'), el.isContentEditable || el.matches('.xt-select__label') ? el.textContent.trim() : null]);
    return { controls, visibleText: document.body.innerText };
  });
  return createHash('sha256').update(JSON.stringify(fields)).digest('hex');
}

export function isLoggedOutXingtuTab(value) {
  const url = URL.parse(value);
  if (!url) return false;
  return url.hostname === 'sso.oceanengine.com' ||
    (url.origin === xingtuOrigin && url.pathname === '/' && url.searchParams.has('redirect_uri'));
}

function transientOrderPage(tab) {
  if (tab.url === 'about:blank') return true;
  if (isLoggedOutXingtuTab(tab.url)) return true;
  const url = URL.parse(tab.url);
  if (url?.origin === redMagicOrigin) return [redMagicListPath, redMagicDetailPath].includes(url.pathname);
  if (url?.origin !== xingtuOrigin) return false;
  return url.pathname === taskListPath || [creatorDetailPath, customerDetailPath].some(prefix =>
    url.pathname.startsWith(prefix) && /^\d+$/.test(url.pathname.slice(prefix.length)));
}

export async function closeCompletedOrderPages(task, name, { completed, active, published = [] }) {
  const isCustomer = name === customerSpace || name.startsWith('星图客户-');
  const customerDetails = new Set();
  const creatorDetails = new Set();
  const creatorOrders = new Set();
  const oldEditors = new Set();
  const publishedIds = new Set(published.filter(item => item.space === name).map(item => item.taskId));
  const publishedForms = new Map(published.filter(item => item.space === name && item.orderKey && item.fingerprint)
    .map(item => [item.orderKey, item.fingerprint]));
  const activeTasks = new Set(active.map(item => item.taskId).filter(Boolean));
  const activeOrders = new Set(active.map(item => item.orderId).filter(Boolean));
  const activeEditors = new Set(active.filter(item => item.creatorSpace === name).map(item => item.editorPage).filter(Boolean));
  for (const item of completed) {
    if (activeTasks.has(item.taskId) || activeOrders.has(item.orderId)) continue;
    if (isCustomer) customerDetails.add(customerDetailPath + item.taskId);
    if (name !== item.creatorSpace) continue;
    creatorDetails.add(creatorDetailPath + item.taskId);
    creatorOrders.add(item.orderId);
    if (item.editorPage && !activeEditors.has(item.editorPage)) oldEditors.add(item.editorPage);
  }
  const tabs = await task.tabs();
  const protectedTasks = new Set(active.filter(item => !item.reclaimable &&
    (isCustomer || !item.creatorSpace || item.creatorSpace === name)).map(item => item.taskId).filter(Boolean));
  const shouldClose = await Promise.all(tabs.map(async tab => {
    if (!tab.label || tab.openedBy !== 'agent') return false;
    const url = URL.parse(tab.url);
    if (isCustomer && url?.origin === xingtuOrigin && url.pathname === '/ad/creator/publish-reconstruct/success' &&
        publishedIds.has(url.searchParams.get('task_id'))) {
      return true;
    }
    if (isCustomer && !tab.active && url?.origin === xingtuOrigin && url.pathname.includes('/recruit-form')) {
      const fingerprint = publishedForms.get(url.searchParams.get('order_key'));
      if (!fingerprint) return false;
      return await draftFingerprint(task.page(tab.label)) === fingerprint;
    }
    const oldTaskList = isCustomer && url?.origin === xingtuOrigin && url.pathname === taskListPath &&
      !url.hash;
    // At batch startup no order in this session has opened a page yet.
    if (tab.url === 'about:blank' && tabs.length > 1) return true;
    const oldSourceView = (name === sourceSpace || isCustomer) && url?.origin === redMagicOrigin &&
      [redMagicListPath, redMagicDetailPath].includes(url.pathname);
    if (tab.active && !oldTaskList && !(oldSourceView && await hasNoOpenForm(task.page(tab.label)))) return false;
    const detail = url?.origin === xingtuOrigin && (customerDetails.has(url.pathname) || creatorDetails.has(url.pathname));
    const orderId = url?.searchParams.get('order_id');
    const creatorSpace = !isCustomer && name !== sourceSpace;
    const overview = creatorSpace && url?.origin === xingtuOrigin && url.pathname === '/sup/creator/user/overview';
    if (overview && !tab.active && tabs.length > 1 && await hasNoOpenForm(task.page(tab.label))) {
      return true;
    }
    if (creatorSpace && !tab.active && url?.origin === 'https://creator.douyin.com' &&
        url.pathname === '/creator-micro/content/upload' && /^\d+$/.test(orderId ?? '') &&
        !activeOrders.has(orderId) && !activeEditors.has(tab.label)) {
      const page = task.page(tab.label);
      const emptyUpload = () => {
        const files = [...document.querySelectorAll('input[type=file]')];
        return document.readyState === 'complete' && document.body.innerText.includes('点击上传') &&
          files.length === 1 && files[0].files?.length === 0 && !files[0].value &&
          !document.querySelector('video, textarea, [contenteditable=true], [role=dialog], [role=progressbar], input:not([type=file]):not([type=hidden])') &&
          !/上传中|转码中|处理中/.test(document.body.innerText);
      };
      if (await page.evaluate(emptyUpload).catch(() => false)) {
        await new Promise(resolve => setTimeout(resolve, 500));
        if (await page.url() === tab.url && await page.evaluate(emptyUpload).catch(() => false)) {
          return true;
        }
      }
    }
    const editor = url?.origin === 'https://creator.douyin.com' &&
      ['/creator-micro/content/upload', '/creator-micro/content/post/video'].includes(url.pathname) &&
      (creatorOrders.has(orderId) || !orderId && oldEditors.has(tab.label) && url.searchParams.get('enter_from') === 'draft');
    const postedEditorRedirect = url?.origin === 'https://creator.douyin.com' && url.pathname === '/creator-micro/content/manage' &&
      oldEditors.has(tab.label);
    const loggedOutLanding = isLoggedOutXingtuTab(tab.url);
    if (oldTaskList || oldSourceView || detail || editor || postedEditorRedirect || loggedOutLanding) {
      return true;
    }
    // An idle, agent-created task detail can be reopened by ID. Preserve every
    // in-progress task and any page with visible editable or modal state.
    const prefix = isCustomer ? customerDetailPath : name !== sourceSpace ? creatorDetailPath : '';
    const id = prefix && url?.origin === xingtuOrigin && url.pathname.startsWith(prefix)
      ? url.pathname.slice(prefix.length) : '';
    if (!/^\d+$/.test(id)) return false;
    // An interrupted upload keeps its Douyin editor. Its Xingtu launch page
    // can be reopened by task ID without changing the upload or its receipt.
    const detachedUpload = !isCustomer && active.some(item =>
      item.creatorSpace === name && item.taskId === id && item.orderId && item.editorPage &&
      tabs.some(candidate => {
        if (candidate.label !== item.editorPage) return false;
        const target = URL.parse(candidate.url);
        return target?.origin === 'https://creator.douyin.com' &&
          ['/creator-micro/content/upload', '/creator-micro/content/post/video'].includes(target.pathname) &&
          target.searchParams.get('order_id') === item.orderId;
      }));
    if (detachedUpload && await task.page(tab.label).evaluate(() =>
      [...document.querySelectorAll('[role="dialog"], .el-dialog')].some(dialog =>
        dialog.getClientRects().length && /是否已完成视频上传/.test(dialog.innerText) &&
        !dialog.querySelector('input, textarea, [contenteditable="true"]'))).catch(() => false)) {
      return true;
    }
    if (protectedTasks.has(id)) return false;
    return hasNoOpenForm(task.page(tab.label));
  }));
  for (const [index, tab] of tabs.entries()) {
    if (shouldClose[index]) await task.page(tab.label).close();
  }
}

export function managedPage(task, tab) {
  return tab.label ? task.page(tab.label) : task.adopt(tab.page);
}

const customerPageReservations = new WeakMap();

// Browser login belongs to the space. Navigation and cleanup belong to the order.
export function orderPages(task, onPageAction) {
  const observed = new WeakMap();
  function observe(page) {
    if (!onPageAction || !page) return page;
    if (observed.has(page)) return observed.get(page);
    const wrapper = new Proxy(page, { get(target, prop) {
      const method = Reflect.get(target, prop, target);
      if (typeof method !== 'function') return method;
      if (!['fill', 'click', 'press', 'setInputFiles'].includes(prop)) return method.bind(target);
      return async (...args) => {
        const start = Date.now();
        const result = await method.apply(target, args);
        onPageAction({ action: prop, start, end: Date.now(), page: target.label, space: task.name });
        return result;
      };
    } });
    observed.set(page, wrapper);
    observed.set(wrapper, wrapper);
    return wrapper;
  }
  const owned = new Map();
  const recovered = new Set();
  function remember(page) {
    const managed = observe(page);
    owned.set(page.targetId, managed);
    return managed;
  }
  return {
    spaceName: task.name,
    async newPage() {
      return remember(await task.newPage());
    },
    async reserveFormPages(findPrior, { reuseLookup = false } = {}) {
      // Reserve both actual tabs before starting a form. Different orders in
      // this session cannot each take the last free tab and strand a draft.
      const previous = customerPageReservations.get(task) ?? Promise.resolve();
      const allocation = previous.then(async () => {
        const lookup = await this.newPage();
        try {
          const prior = await findPrior?.();
          return prior ? { lookup, prior } : { lookup, form: reuseLookup ? lookup : await this.newPage() };
        } catch (error) {
          await lookup.close();
          throw error;
        }
      });
      customerPageReservations.set(task, allocation.catch(() => {}));
      return allocation;
    },
    trackPopup: remember,
    async watchUploadPopup(opener) {
      const existing = new Set((await task.tabs()).map(tab => tab.targetId));
      return async () => {
        for (const tab of await task.tabs()) {
          if (existing.has(tab.targetId)) continue;
          const url = URL.parse(tab.url);
          if (url?.origin !== 'https://creator.douyin.com' ||
              !['/creator-micro/content/upload', '/creator-micro/content/post/video'].includes(url.pathname)) continue;
          try {
            const { targetInfo } = await task.cdp('Target.getTargetInfo', { targetId: tab.targetId });
            existing.add(tab.targetId);
            if (opener.targetId && targetInfo.openerId === opener.targetId) return remember(await managedPage(task, tab));
          } catch (error) {
            if (!/No target with given id|target (?:was |is )?closed/i.test(error.message)) throw error;
            existing.add(tab.targetId);
          }
        }
      };
    },
    async tabs() {
      return (await task.tabs()).filter(tab => owned.has(tab.targetId) || recovered.has(tab.targetId));
    },
    async peekTabs(matches) {
      return (await task.tabs()).filter(matches);
    },
    async recoverTabs(matches) {
      const tabs = (await task.tabs()).filter(matches);
      for (const tab of tabs) recovered.add(tab.targetId);
      return tabs;
    },
    page(label) {
      return observe(task.page(label));
    },
    adopt(page) {
      return task.adopt(page);
    },
    closeTransient() {
      return this.closeOwned([], transientOrderPage, true);
    },
    async closeOwned(keep = [], matches = () => true, inspectDetail = false) {
      const retained = new Set(keep);
      const tabs = await task.tabs();
      const closable = tabs.filter(tab => tab.openedBy === 'agent' && matches(tab) && !retained.has(tab.label) &&
        (owned.has(tab.targetId) || tab.label && recovered.has(tab.targetId)));
      const closed = await Promise.allSettled(closable.map(async tab => {
        const page = owned.get(tab.targetId) ?? task.page(tab.label);
        if (inspectDetail && [creatorDetailPath, customerDetailPath].some(prefix =>
          URL.parse(tab.url)?.pathname.startsWith(prefix)) && !await hasNoOpenForm(page)) return;
        await page.close();
        owned.delete(tab.targetId);
        recovered.delete(tab.targetId);
      }));
      const failed = closed.find(result => result.status === 'rejected');
      if (failed) throw failed.reason;
      return closed.length;
    },
  };
}

export function recoverTabs(task, matches) {
  return task.recoverTabs ? task.recoverTabs(matches) : task.tabs().then(tabs => tabs.filter(matches));
}

let customerReloginChain = Promise.resolve();

function customerLoginError(message = `星图客户账号（「${customerSpaceLabel}」空间）登录失效或需完成一次滑块验证后继续`) {
  return Object.assign(new Error(message), { code: 'XINGTU_CUSTOMER_LOGIN_REQUIRED' });
}

async function inspectCustomerAuthState(page) {
  if (typeof page?.evaluate !== 'function') return { mismatch: false };
  try {
    return await page.evaluate(() => {
      const href = location.href;
      const host = location.hostname;
      const path = location.pathname;
      const text = document.body?.innerText ?? '';
      if (host === 'sso.oceanengine.com' || (location.origin === 'https://www.xingtu.cn' && path === '/')) {
        return { mismatch: true, reason: 'redirected-to-login', href };
      }
      if (text.includes('权限不足，请切换身份') || text.includes('尚未完成全部资质认证')) {
        return { mismatch: true, reason: 'role-mismatch', href };
      }
      if (path.startsWith('/ad/creator/recruitment/detail/') && /任务ID\s*\n\s*-\s*\n\s*一口价范围/.test(text)) {
        return { mismatch: true, reason: 'unauthenticated-detail', href };
      }
      return { mismatch: false, href };
    });
  } catch {
    return { mismatch: false };
  }
}

function pauseMs(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

// Recover customer session from the Xingtu homepage when the shared profile switched to a creator role.
// Never interact with or attempt to solve any CAPTCHA / human-verification iframe.
export async function ensureCustomerSession(page, targetUrl, { wait = pauseMs } = {}) {
  if (typeof page?.evaluate !== 'function' || typeof page?.goto !== 'function' || typeof page?.click !== 'function') {
    return false;
  }
  const initial = await inspectCustomerAuthState(page);
  if (!initial.mismatch) return false;

  const destination = targetUrl ?? await page.url();
  const runRecovery = async () => {
    if (destination && /^https:\/\/www\.xingtu\.cn\/ad\//.test(destination)) {
      await page.goto(destination);
      await wait(1200);
      const rechecked = await inspectCustomerAuthState(page);
      if (!rechecked.mismatch) return true;
    }

    await page.goto(xingtuOrigin + '/');
    await wait(1500);
    if (typeof page.waitForSelector === 'function') {
      await page.waitForSelector('loc=role:link[name="客户"]', { state: 'visible', timeout: 8000 }).catch(() => {});
    }
    await page.click('loc=role:link[name="客户"]', { label: '从首页进入星图客户登录' });
    await wait(2200);

    const afterEntryUrl = await page.url();
    if (/^https:\/\/www\.xingtu\.cn\/ad\//.test(afterEntryUrl)) {
      const checkAd = await inspectCustomerAuthState(page);
      if (!checkAd.mismatch) {
        if (destination && destination !== afterEntryUrl) await page.goto(destination);
        return true;
      }
    }

    if (URL.parse(afterEntryUrl)?.hostname === 'sso.oceanengine.com') {
      await page.click('text="邮箱登录"', { label: '切换星图客户邮箱登录' }).catch(() => {});
      await wait(900);
      const loginForm = await page.evaluate(() => {
        const hasCaptcha = [...document.querySelectorAll('iframe')].some(frame =>
          /verifycenter\/captcha|verify\.zijieapi\.com/i.test(frame.src || '') && frame.getBoundingClientRect().width > 0);
        const email = document.querySelector('input[name="email"]')?.value ?? '';
        const password = document.querySelector('input[name="password"]')?.value ?? '';
        const agreeChecked = Boolean(document.querySelector('.account-center-agreement-check.checked'));
        return { hasCaptcha, hasAutofill: email.length > 0 && password.length > 0, agreeChecked };
      });
      if (loginForm.hasCaptcha) {
        throw customerLoginError(`星图客户账号（「${customerSpaceLabel}」空间）登录出现滑块验证码，请在浏览器完成一次验证后继续`);
      }
      if (!loginForm.hasAutofill) {
        throw customerLoginError(`星图客户账号（「${customerSpaceLabel}」空间）未检测到已保存的客户登录凭证，请在浏览器登录后继续`);
      }
      await page.click('input[name="email"]', { label: '激活已保存的客户邮箱凭证' });
      if (!loginForm.agreeChecked) {
        await page.click('.account-center-agreement-check', { label: '勾选客户登录服务协议' });
      }
      await page.click('button.account-center-action-button', { label: '提交星图客户登录' });

      for (let step = 0; step < 12; step++) {
        await wait(400);
        const nowUrl = await page.url();
        if (/^https:\/\/www\.xingtu\.cn\/ad\//.test(nowUrl)) {
          if (destination && destination !== nowUrl) await page.goto(destination);
          await wait(1200);
          const verified = await inspectCustomerAuthState(page);
          if (!verified.mismatch) return true;
          break;
        }
        const gated = await page.evaluate(() =>
          [...document.querySelectorAll('iframe')].some(frame =>
            /verifycenter\/captcha|verify\.zijieapi\.com/i.test(frame.src || '') && frame.getBoundingClientRect().width > 0));
        if (gated) {
          throw customerLoginError(`星图客户账号（「${customerSpaceLabel}」空间）重登触发拼图滑块验证，请在浏览器完成一次验证后继续`);
        }
      }
    }

    throw customerLoginError();
  };

  const task = customerReloginChain.then(runRecovery);
  customerReloginChain = task.catch(() => {});
  return task;
}

export async function openDetail(task, url, fallback) {
  const tabs = await task.tabs();
  const detail = tabs.find(tab => hasPath(tab.url, url.origin, url.pathname));
  const reusable = detail ?? tabs.find(fallback);
  const page = reusable ? await managedPage(task, reusable) : await task.newPage();
  if (!detail) await page.goto(url.href);
  return page;
}

export async function readCustomerTask(page, expectedTitle, expectedId) {
  const expectedUrl = expectedId ? `${xingtuOrigin}${customerDetailPath}${expectedId}` : undefined;
  await ensureCustomerSession(page, expectedUrl);
  try {
    await page.waitForFunction(() => /任务ID\s*[：:]?\s*\d+/.test(document.body.innerText), undefined, { timeout: visible.timeout });
  } catch (error) {
    if (!/timed out/i.test(error.message) || typeof page.reload !== 'function') throw error;
    const recovered = await ensureCustomerSession(page, expectedUrl);
    if (!recovered) await page.reload();
    await page.waitForFunction(() => /任务ID\s*[：:]?\s*\d+/.test(document.body.innerText), undefined, { timeout: 25000 });
  }
  const url = new URL(await page.url());
  const taskId = url.pathname.slice(customerDetailPath.length);
  check(url.origin === xingtuOrigin && url.pathname.startsWith(customerDetailPath) && /^\d+$/.test(taskId) &&
    (!expectedId || taskId === expectedId), '客户详情的任务 ID 与本单不符');
  const contents = await snapshot(page);
  const header = contents.match(/^[ \t]+heading(?: \[[^\n]*\])?\n[ \t]+text "([^\n]+)"\n[ \t]+container\n[ \t]+container\n[ \t]+text "任务ID"\n[ \t]+container\n[ \t]+text "(\d+)"/m);
  check(header?.[1] === expectedTitle && header[2] === taskId, '客户详情的标题或页面任务 ID 与本单不符');
  return { taskId, title: expectedTitle, contents };
}

export function creatorLoginError(account, platform = '巨量星图') {
  const label = account ? `「${account}」` : '当前品类';
  return Object.assign(
    new Error(`已暂停｜星图达人账号${label}${platform}登录已失效，请在 Ego Lite 对应达人空间重新登录`),
    { code: 'XINGTU_CREATOR_LOGIN_REQUIRED' },
  );
}

export async function readCreatorTask(page, taskId, title, account = creatorName, timeout = visible.timeout) {
  if (typeof page.url === 'function' && isLoggedOutXingtuTab(await page.url())) {
    throw creatorLoginError(account, '巨量星图');
  }
  const identity = ({ taskId, title, account }) => {
    const text = document.body?.innerText ?? '';
    const lines = text.split('\n').map(line => line.trim());
    const user = document.querySelector('.user-name')?.innerText.trim();
    return (!title || lines.includes(title)) && (user ? user === account : lines.includes(account)) &&
      new RegExp(`任务ID\\s*[：:]?\\s*${taskId}(?!\\d)`).test(text);
  };
  const target = { taskId, title, account };
  try {
    await page.waitForFunction(identity, target, { timeout });
  } catch (error) {
    if (typeof page.url === 'function' && isLoggedOutXingtuTab(await page.url())) {
      throw creatorLoginError(account, '巨量星图');
    }
    throw error;
  }
  const verified = await page.evaluate(identity, target);
  check(hasPath(await page.url(), xingtuOrigin, creatorDetailPath + taskId) && verified,
    '达人详情的账号、任务名或任务 ID 与本单不符');
}

export async function openCreatorTask(task, taskId, taskTitle, account = creatorName, timeout = visible.timeout) {
  const url = submissionUrl(taskId);
  // A retry can read its original agent-created detail page (or logged-out redirect tab) without consuming a new tab.
  await task.recoverTabs?.(tab => tab.openedBy === 'agent' &&
    (hasPath(tab.url, url.origin, url.pathname) || isLoggedOutXingtuTab(tab.url)));
  const page = await openDetail(task, url, tab =>
    isLoggedOutXingtuTab(tab.url) ||
    (['任务大厅 - 巨量星图', '任务列表 - 巨量星图'].includes(tab.title) && URL.parse(tab.url)?.origin === xingtuOrigin));
  await readCreatorTask(page, taskId, taskTitle, account, timeout);
  return page;
}
