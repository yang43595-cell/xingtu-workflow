import { readFileSync } from 'node:fs';

const polishing = {
  creator: '造物者官方旗舰店小气泡抛光面膜',
  creatorId: '7714238583402987562',
  space: '星图官方号接单',
  requiredIds: ['1840316938748992', '3751327060468039907'],
  templateId: '7714991425498447923',
  templateName: '抛光-12.3刘洋 外星人-毛孔开头-删功效',
};

export const categories = ['抛光', '软膜', '眼膜', '泥膜'];
const configFile = new URL('./.xingtu-local/categories.json', import.meta.url);

function settingsFor(category) {
  const defaults = category === '抛光' ? polishing : {};
  try {
    const overrides = JSON.parse(readFileSync(configFile, 'utf8'));
    return { ...defaults, ...overrides[category] };
  } catch (error) {
    if (error.code === 'ENOENT') return defaults;
    throw error;
  }
}

export function triggerAdminFor(category) {
  return settingsFor(category).triggerAdminId;
}

export function categoryOf(entry) {
  const category = entry.category ?? '抛光'; // Historical receipts predate the category column.
  if (!categories.includes(category)) throw new Error('请在登记表「品类」选择抛光、软膜、眼膜或泥膜');
  return category;
}

export function accountFor(entry) {
  const category = categoryOf(entry);
  const settingsForCategory = entry.account ?? settingsFor(category);
  const { creator, creatorId, space } = settingsForCategory;
  if (!creator?.trim() || typeof creatorId !== 'string' || !/^\d+$/.test(creatorId) || !space?.trim()) {
    throw new Error(`「${category}」的达人账号、星图 ID 和登录空间待配置`);
  }
  return { creator, creatorId, space };
}

export function templateFor(entry) {
  const category = categoryOf(entry);
  const template = settingsFor(category);
  if (!(typeof template.templateId === 'string' && /^\d+$/.test(template.templateId)) || !template.templateName) throw new Error(`「${category}」的创建星图模板待配置`);
  return template;
}

export function categoryTaskTitle(entry) {
  const category = categoryOf(entry);
  const name = (entry.name ?? '').trim();
  if (!name) return `${category}-${String(entry.videoId ?? '').trim()}`;
  return name.startsWith(category + '-') ? name : `${category}-${name}`;
}
