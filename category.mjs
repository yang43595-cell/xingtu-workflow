import { getBrandConfig } from './config/brand.mjs';

const initialBrand = getBrandConfig();
export const brandName = initialBrand.brandName;
export const customerAccount = Object.freeze({ ...initialBrand.customer });
export const categories = Object.keys(initialBrand.categories ?? {});
export const defaultCategory = initialBrand.defaultCategory ?? categories[0];

export function categorySettingsFor(category = defaultCategory) {
  return getBrandConfig().categories?.[category] ?? {};
}

export function triggerAdminFor(category) {
  return categorySettingsFor(category).triggerAdminId;
}

export function categoryOf(entry = {}) {
  const category = entry.category ?? defaultCategory;
  const currentCategories = Object.keys(getBrandConfig().categories ?? {});
  const allowed = currentCategories.length ? currentCategories : categories;
  if (!allowed.includes(category)) {
    throw new Error(`请在登记表「品类」选择${allowed.join('、')}`);
  }
  return category;
}

export function accountFor(entry) {
  const category = categoryOf(entry);
  const settings = entry?.account ?? categorySettingsFor(category);
  const { creator, creatorId, space } = settings;
  if (!creator?.trim() || typeof creatorId !== 'string' || !/^\d+$/.test(creatorId) || !space?.trim()) {
    throw new Error(`「${category}」的达人账号、星图 ID 和登录空间待配置`);
  }
  return { creator, creatorId, space };
}

export function templateFor(entry) {
  const category = categoryOf(entry);
  const template = categorySettingsFor(category);
  if (!(typeof template.templateId === 'string' && /^\d+$/.test(template.templateId)) || !template.templateName) {
    throw new Error(`「${category}」的创建星图模板待配置`);
  }
  return template;
}

export function qianchuanAccountsFor(entry = {}) {
  const brand = getBrandConfig();
  const category = entry?.category ? categoryOf(entry) : defaultCategory;
  const settings = brand.categories?.[category] ?? {};
  const list = Array.isArray(settings.qianchuanAccountIds) && settings.qianchuanAccountIds.length
    ? settings.qianchuanAccountIds
    : (brand.qianchuanAccountIds ?? []);
  return list.map(id => String(id).trim()).filter(Boolean);
}

export function pricingFor(entry = {}) {
  const brand = getBrandConfig();
  const category = entry?.category ? categoryOf(entry) : defaultCategory;
  const settings = brand.categories?.[category] ?? {};
  return {
    budget: 10000,
    price: 300,
    maxPrice: 301,
    ...(brand.pricing ?? {}),
    ...(settings.pricing ?? {}),
  };
}

export function categoryTaskTitle(entry) {
  const category = categoryOf(entry);
  const name = (entry.name ?? '').trim();
  if (!name) return `${category}-${String(entry.videoId ?? '').trim()}`;
  return name.startsWith(category + '-') ? name : `${category}-${name}`;
}
