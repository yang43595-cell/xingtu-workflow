import { categorySettingsFor, defaultCategory } from '../../../../category.mjs';

const defaultCreator = categorySettingsFor(defaultCategory).creator ?? '';
const editorPath = '/creator-micro/content/post/video';
const titleSelector = 'input[placeholder="填写作品标题，为作品获得更多流量"]';
const descriptionSelector = '.editor-comp-publish[contenteditable="true"]';

const topicPattern = /#[\p{L}\p{M}\p{N}_]+/gu;
const maxTopics = 5;
const topicEntitySelector = 'a, [contenteditable="false"], [data-topic-id], [data-hashtag-id], [data-challenge-id], [class*="hashtag"], [class*="mention"], [class*="topic"]';
const selectors = { titleSelector, descriptionSelector, topicEntitySelector };

export function captionFor({ sheetCopy, caption, category = defaultCategory } = {}) {
  const catSettings = categorySettingsFor(category);
  const fallbackCaption = catSettings.defaultCaption ?? '';
  const fallbackTopics = Array.isArray(catSettings.defaultTopics) && catSettings.defaultTopics.length
    ? catSettings.defaultTopics
    : topicNames(fallbackCaption);
  const text = caption ?? sheetCopy ?? fallbackCaption;
  if (typeof text !== 'string' || !text.trim()) throw new Error('请提供作品简介');
  const withTopics = fallbackTopics.length && caption === undefined && sheetCopy && !topicNames(text).length
    ? `${text.trim()} ${fallbackTopics.join(' ')}`
    : text.trim();
  let topicCount = 0;
  const result = withTopics.replace(topicPattern, topic => ++topicCount <= maxTopics ? topic : '').trim();
  if (result.length > 1000) throw new Error('作品简介超过 1000 字');
  return result;
}

function topicNames(text) {
  return [...new Set(text.match(topicPattern) ?? [])];
}

function normalizedCaption(text) {
  return text?.replace(/\s+/g, ' ').replace(/\s*#/g, ' #').replace(/\s+([，。！？、,.!?])/g, '$1').trim();
}

export function matchesCaption(editor, caption) {
  return editor?.title === '' && typeof caption === 'string' && caption.length > 0 &&
    normalizedCaption(editor.description) === normalizedCaption(caption) &&
    Array.isArray(editor.topics) && topicNames(caption).every(topic => editor.topics.includes(topic));
}

function normalize(text) {
  return text.replace(/[‐‑–—]/g, '-').replace(/\s+/g, ' ').trim();
}

function editorState({ titleSelector, descriptionSelector, topicEntitySelector, confirmedTopic }) {
  const video = document.querySelector('video');
  const field = document.querySelector(descriptionSelector);
  const clean = value => value?.replaceAll('\u200b', '').replaceAll('\u00a0', ' ');
  const topics = [...(field?.querySelectorAll(topicEntitySelector) ?? [])]
    .map(node => clean(node.innerText)?.trim())
    .filter(text => /^#[\p{L}\p{M}\p{N}_]+$/u.test(text ?? ''));
  if (confirmedTopic) return topics.includes(confirmedTopic);
  return {
    title: document.querySelector(titleSelector)?.value,
    description: clean(field?.innerText),
    topics: [...new Set(topics)],
    duration: video?.duration,
    width: video?.videoWidth,
    height: video?.videoHeight,
  };
}

export async function readEditor(page) {
  return page.evaluate(editorState, selectors);
}

export function matchesEditorTask(snapshot, taskTitle, creator, domCreatorMatched = false) {
  const title = normalize(taskTitle);
  const taskMatches = snapshot.split('\n').some(line => {
    const name = line.match(/(?:^|")\s*任务\s*[:：]\s*([^"]+)(?:"|$)/)?.[1];
    return name && normalize(name) === title;
  });
  return snapshot.includes('星图任务') && (snapshot.includes(creator) || domCreatorMatched) && taskMatches;
}

export async function pageHasCreatorIdentity(page, creator) {
  if (!page || typeof page.evaluate !== 'function' || !creator) return false;
  return page.evaluate(expected => {
    const paidInput = document.querySelector('input[placeholder="请输入付费场景下的视频标题"]');
    return paidInput?.value === `@${expected}的付费视频`;
  }, creator).catch(() => false);
}

export async function verifyEditorContext(page, { taskTitle, orderId, creator = defaultCreator }, {
  timeout = 15000,
  interval = 500,
  sleep = ms => new Promise(resolve => setTimeout(resolve, ms)),
} = {}) {
  if (!taskTitle?.trim() || typeof orderId !== 'string' || !/^\d+$/.test(orderId)) {
    throw new Error('请提供本次星图任务名和投稿入口订单 ID');
  }
  const url = new URL(await page.url());
  const pageOrder = url.searchParams.get('order_id');
  if (url.origin !== 'https://creator.douyin.com' || url.pathname !== editorPath ||
      (pageOrder ? pageOrder !== orderId : url.searchParams.get('enter_from') !== 'draft')) {
    throw new Error('编辑页与本次星图投稿入口不一致');
  }

  const deadline = Date.now() + timeout;
  while (true) {
    const snapshot = await page.snapshot({ scope: 'full_page' });
    const domCreatorMatched = snapshot.includes(creator) ? true : await pageHasCreatorIdentity(page, creator);
    if (matchesEditorTask(snapshot, taskTitle, creator, domCreatorMatched)) return;
    const remaining = deadline - Date.now();
    if (remaining <= 0) break;
    await sleep(Math.min(interval, remaining));
  }
  throw new Error('编辑器中未核实对应的星图任务和达人账号');
}

function topicOption({ topic, descriptionSelector, select = false }) {
  const field = document.querySelector(descriptionSelector);
  const visible = node => node.getClientRects().length && getComputedStyle(node).visibility === 'visible';
  const suggestions = [...document.querySelectorAll('.mention-suggest-mount-dom [class*="tag-hash-view-name"]')]
    .filter(node => visible(node) && node.innerText?.trim() === topic.slice(1));
  if (suggestions.length) {
    if (select) suggestions[0].click();
    return true;
  }
  const exact = node => {
    const value = node.innerText?.trim();
    return value === topic || value === topic.slice(1);
  };
  const options = [...document.querySelectorAll('button, li, a, span, div, [role="option"]')].filter(node =>
    !field?.contains(node) && !node.closest('label') && exact(node) && ![...node.children].some(exact) &&
    visible(node));
  if (!options.length) return false;
  if (select) options[0].click();
  return true;
}

async function addTopic(page, topic) {
  if (typeof page.focus === 'function') {
    await page.focus(descriptionSelector).catch(() => {});
  }
  await page.press(descriptionSelector, 'Meta+ArrowDown');
  await page.keyboard.type('#');
  await page.keyboard.insertText(topic.slice(1));
  const input = { topic, descriptionSelector };
  await page.waitForFunction(topicOption, input, { timeout: 8000 }).catch(error => {
    throw new Error(`未找到唯一话题候选 ${topic}，请在编辑器确认后续跑`, { cause: error });
  });
  const expected = { ...selectors, confirmedTopic: topic };
  let lastError;
  for (let attempt = 0; attempt < 3; attempt++) {
    if (await page.evaluate(editorState, expected)) return;
    if (!await page.evaluate(topicOption, { ...input, select: true })) break;
    try {
      await page.waitForFunction(editorState, expected, { timeout: 3000 });
      return;
    } catch (error) {
      if (!/timed out/i.test(error.message)) {
        throw new Error(`话题 ${topic} 尚未生效，请在编辑器确认后续跑`, { cause: error });
      }
      lastError = error;
    }
  }
  throw new Error(`话题 ${topic} 尚未生效，请在编辑器确认后续跑`, { cause: lastError });
}

async function replaceDescription(page, text) {
  try {
    await page.fill(descriptionSelector, text);
  } catch (error) {
    if (!/page\.fill did not accept the text/i.test(error.message)) throw error;
    await page.click(descriptionSelector);
    await page.press(descriptionSelector, 'ControlOrMeta+A');
    await page.press(descriptionSelector, 'Backspace');
    if (text) await page.keyboard.insertText(text);
  }
}

async function fillCaption(page, caption) {
  const [opening, ...rest] = caption.split(/(#[\p{L}\p{M}\p{N}_]+)/gu);
  for (let pass = 0; pass < 2; pass++) {
    try {
      if (pass > 0) await replaceDescription(page, '');
      await replaceDescription(page, opening);
      for (let index = 0; index < rest.length; index += 2) {
        await addTopic(page, rest[index]);
        const text = rest[index + 1];
        if (text?.trim()) {
          await page.press(descriptionSelector, 'Meta+ArrowDown');
          await page.keyboard.insertText(text);
        }
      }
      return;
    } catch (error) {
      if (pass === 1 || !/未找到唯一话题候选/.test(error.message)) throw error;
    }
  }
}

export async function prepareVerifiedEditor(page, { taskTitle, orderId, caption, sheetCopy, creator = defaultCreator, category, contextVerified = false }) {
  const expected = captionFor({ sheetCopy, caption, category });
  if (!contextVerified) await verifyEditorContext(page, { taskTitle, orderId, creator });

  const current = await readEditor(page);
  if (!Number.isFinite(current.duration) || current.duration <= 0 || !current.width || !current.height) {
    throw new Error('编辑器中的视频预览尚未加载');
  }
  if (current.title !== '') {
    await page.fill(titleSelector, '');
  }
  if (!matchesCaption({ ...current, title: '' }, expected)) {
    await fillCaption(page, expected);
  }

  const final = await readEditor(page);
  if (!matchesCaption(final, expected)) {
    throw new Error('作品标题未留空、简介回读不符或话题未生效');
  }
  return { outcome: 'prepared-for-review', taskTitle, orderId, creator, sheetCopy, caption: expected, ...final };
}
