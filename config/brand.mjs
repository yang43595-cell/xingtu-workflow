import { existsSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { join, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { readMachineSettings, stateDirectory as rootStateDirectory } from './machine.mjs';

export const defaultBrandId = 'zaowuzhe';

const projectRoot = fileURLToPath(new URL('../', import.meta.url));
const localStateLink = fileURLToPath(new URL('../.xingtu-local', import.meta.url));
const localBrandMarker = fileURLToPath(new URL('../.xingtu-brand', import.meta.url));

const zaowuzheDefaults = {
  brandId: defaultBrandId,
  brandName: '造物者',
  defaultCategory: '抛光',
  customer: {
    companyName: '沃虎星图-厦门植之物商贸有限公司',
    accountId: '1783082009904138',
    space: '星图角色接入',
    profileName: '洋 刘',
    aliases: ['洋 刘', '星图广告主'],
  },
  qianchuanAccountIds: [
    '1771908417273869',
    '1840316908971072',
    '1825001157254211',
    '1771908347695112',
    '1771908448774280',
    '1782147151966218',
    '1840316938748992',
    '1819411137948739',
  ],
  pricing: {
    budget: 10000,
    price: 300,
    maxPrice: 301,
  },
  workbook: {
    token: 'IOUSs8gWCh46MbtrdVscSfTAnFh',
    feishuProfile: '',
    shareTasksAcrossSheets: true,
    allowUnprotectedWriteback: true,
  },
  categories: {
    抛光: {
      sheetId: '957fc5',
      active: true,
      shareTasks: true,
      creator: '造物者官方旗舰店小气泡抛光面膜',
      creatorId: '7714238583402987562',
      space: '星图官方号接单',
      profileName: '星图抛光',
      requiredIds: ['1840316938748992', '3751327060468039907'],
      templateId: '7714991425498447923',
      templateName: '抛光-12.3刘洋 外星人-毛孔开头-删功效',
      strictPolishNotes: true,
      defaultCaption: '不必行色匆匆，不必光芒四射，不必成为别人，只需做自己。#清洁 #造物者温泉酸面膜 #油皮 #护肤 #油痘肌',
      defaultTopics: ['#清洁', '#造物者温泉酸面膜', '#油皮', '#护肤', '#油痘肌'],
    },
    软膜: {
      sheetId: '2VfYKk',
      active: true,
      shareTasks: true,
      space: '星图软膜达人',
      profileName: '星图软膜',
    },
    眼膜: {
      sheetId: '2VfYKl',
      active: true,
      shareTasks: true,
      space: '星图眼膜达人',
      profileName: '星图眼膜',
    },
    泥膜: {
      sheetId: '2VfYKm',
      active: false,
      shareTasks: true,
      space: '星图泥膜达人',
      profileName: '星图泥膜',
    },
  },
};

export function sanitizeBrandId(value) {
  const id = String(value ?? '').trim();
  if (!/^[a-z0-9][a-z0-9_-]{0,47}$/i.test(id)) {
    throw new Error(`品牌标识「${id}」无效，请使用字母、数字、连字符或下划线（如 zaowuzhe、new-brand）`);
  }
  return id.toLowerCase();
}

export function extractBrandFromArgs(argv = process.argv.slice(2)) {
  const rest = [];
  let brandId = null;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--brand') {
      const next = argv[i + 1];
      if (!next || next.startsWith('--')) throw new Error('请在 --brand 后传入品牌标识');
      brandId = sanitizeBrandId(next);
      i++;
      continue;
    }
    if (arg.startsWith('--brand=')) {
      brandId = sanitizeBrandId(arg.slice('--brand='.length));
      continue;
    }
    rest.push(arg);
  }
  return { brandId, argv: rest };
}

function readTextIfExists(filePath) {
  try {
    return readFileSync(filePath, 'utf8');
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
}

function isEgoHelperDaemon(argv0 = process.argv[0]) {
  return /(?:^|[\\/])ego(?:[\s._-]|$)/i.test(String(argv0 ?? ''));
}

export function resolveBrandId({
  argv = process.argv.slice(2),
  argv0 = process.argv[0],
  env = process.env,
  globalObj = globalThis,
  brandFile = localBrandMarker,
  machine,
} = {}) {
  const parsed = extractBrandFromArgs(argv);
  if (parsed.brandId) return parsed.brandId;
  if (typeof globalObj?.__XINGTU_BRAND__ === 'string' && globalObj.__XINGTU_BRAND__.trim()) {
    return sanitizeBrandId(globalObj.__XINGTU_BRAND__);
  }
  const pinned = brandFile ? readTextIfExists(brandFile)?.trim() : null;
  if (pinned) return sanitizeBrandId(pinned);
  if (!isEgoHelperDaemon(argv0) && env?.XINGTU_BRAND?.trim()) {
    return sanitizeBrandId(env.XINGTU_BRAND);
  }
  const machineConfig = machine ?? readMachineSettings();
  if (machineConfig?.activeBrand?.trim()) return sanitizeBrandId(machineConfig.activeBrand);
  return defaultBrandId;
}

export const activeBrandId = resolveBrandId();

function defaultBaseStateDir() {
  return existsSync(localStateLink) ? localStateLink : rootStateDirectory;
}

export function brandStateDirectory(baseDir = defaultBaseStateDir(), brandId = activeBrandId) {
  const clean = sanitizeBrandId(brandId);
  if (clean === defaultBrandId) return baseDir;
  const suffix = `${sep}brands-state${sep}${clean}`;
  const trimmed = String(baseDir).replace(/[\\/]+$/, '');
  if (trimmed.endsWith(suffix)) return baseDir;
  try {
    const real = realpathSync(baseDir).replace(/[\\/]+$/, '');
    if (real.endsWith(suffix)) return baseDir;
  } catch {}
  return join(baseDir, 'brands-state', clean);
}

export function runtimeDirectoryForBrand(baseRuntimeDir, brandId = activeBrandId) {
  const clean = sanitizeBrandId(brandId);
  if (clean === defaultBrandId) return baseRuntimeDir;
  const trimmed = String(baseRuntimeDir).replace(/[\\/]+$/, '');
  const suffix = `-${clean}`;
  return trimmed.endsWith(suffix) ? trimmed : `${trimmed}${suffix}`;
}

export const activeStateDirectory = brandStateDirectory(defaultBaseStateDir(), activeBrandId);

function readJsonIfExists(filePath) {
  try {
    return JSON.parse(readFileSync(filePath, 'utf8'));
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
}

export function brandConfigCandidates(brandId, {
  localState = localStateLink,
  globalState = rootStateDirectory,
  project = projectRoot,
} = {}) {
  const clean = sanitizeBrandId(brandId);
  return [
    join(localState, 'brands', `${clean}.json`),
    join(globalState, 'brands', `${clean}.json`),
    join(project, 'config', 'brands', `${clean}.json`),
  ];
}

function mergeLegacyZaowuzheOverrides(base, localState = localStateLink, globalState = rootStateDirectory) {
  const legacy = readJsonIfExists(join(localState, 'categories.json')) ??
    readJsonIfExists(join(globalState, 'categories.json'));
  if (!legacy || typeof legacy !== 'object') return structuredClone(base);
  const merged = structuredClone(base);
  if (typeof legacy.customerProfile === 'string' && legacy.customerProfile.trim()) {
    merged.customer.profileSelector = legacy.customerProfile.trim();
  }
  for (const [cat, overrides] of Object.entries(legacy)) {
    if (cat === 'customerProfile' || !overrides || typeof overrides !== 'object') continue;
    const prev = merged.categories[cat] ?? {};
    const nextCat = { ...prev };
    for (const [key, val] of Object.entries(overrides)) {
      if (val === '' && prev[key] !== undefined && prev[key] !== null && prev[key] !== '') continue;
      nextCat[key] = val;
    }
    merged.categories[cat] = nextCat;
  }
  return merged;
}

function mergeBrandLayers(base, override) {
  if (!override || typeof override !== 'object') return structuredClone(base);
  const result = {
    ...structuredClone(base),
    ...override,
    customer: { ...(base.customer ?? {}), ...(override.customer ?? {}) },
    pricing: { ...(base.pricing ?? {}), ...(override.pricing ?? {}) },
    workbook: { ...(base.workbook ?? {}), ...(override.workbook ?? {}) },
    categories: {},
  };
  const categoryKeys = override.categories
    ? Object.keys(override.categories)
    : Object.keys(base.categories ?? {});
  for (const key of categoryKeys) {
    result.categories[key] = {
      ...(base.categories?.[key] ?? {}),
      ...(override.categories?.[key] ?? {}),
    };
  }
  if (!result.defaultCategory || !result.categories[result.defaultCategory]) {
    result.defaultCategory = Object.keys(result.categories)[0] ?? null;
  }
  return result;
}

export function loadBrandConfig(brandId = activeBrandId, paths = {}) {
  const clean = sanitizeBrandId(brandId);
  const candidates = brandConfigCandidates(clean, paths);
  const filePath = candidates.find(candidate => existsSync(candidate)) ?? null;
  const raw = filePath ? readJsonIfExists(filePath) : null;

  if (clean === defaultBrandId) {
    const withLegacy = mergeLegacyZaowuzheOverrides(zaowuzheDefaults, paths.localState, paths.globalState);
    const config = raw ? mergeBrandLayers(withLegacy, { ...raw, brandId: clean }) : withLegacy;
    return { ...config, configPath: filePath };
  }

  if (!raw) {
    throw new Error(
      `未找到品牌「${clean}」的配置文件。请先运行 node ops/init-brand.mjs ${clean} 生成配置模板（路径：${candidates[0]}）`
    );
  }

  const baseDefaults = {
    brandId: clean,
    brandName: raw.brandName ?? clean,
    customer: { aliases: [] },
    qianchuanAccountIds: [],
    pricing: { budget: 10000, price: 300, maxPrice: 301 },
    workbook: { feishuProfile: '', shareTasksAcrossSheets: true },
    categories: {},
  };
  const config = mergeBrandLayers(baseDefaults, { ...raw, brandId: clean });
  return { ...config, configPath: filePath };
}

export function validateBrandConfig(config, { requireActiveTemplates = false } = {}) {
  const issues = [];
  if (!config || typeof config !== 'object') return ['品牌配置对象为空'];
  if (!config.brandName?.trim()) issues.push('缺少 brandName（星图商品所属品牌名）');
  if (!config.customer?.companyName?.trim()) issues.push('缺少 customer.companyName（星图广告主右上角主体全称）');
  if (!/^\d{6,30}$/.test(String(config.customer?.accountId ?? '').trim())) {
    issues.push('缺少有效的 customer.accountId（数字格式的星图广告主 ID）');
  }
  if (!config.customer?.space?.trim()) issues.push('缺少 customer.space（客户侧 Ego 浏览器空间名）');
  if (!Array.isArray(config.qianchuanAccountIds) || !config.qianchuanAccountIds.length ||
      config.qianchuanAccountIds.some(id => !/^\d{10,30}$/.test(String(id ?? '').trim()))) {
    issues.push('缺少有效的 qianchuanAccountIds（10–30 位数字格式的巨量千川账户 ID 数组）');
  }
  const { budget, price, maxPrice } = config.pricing ?? {};
  if (!Number.isInteger(budget) || budget <= 0 || !Number.isInteger(price) || price <= 0 ||
      !Number.isInteger(maxPrice) || maxPrice < price) {
    issues.push('pricing 须提供有效的整数 budget、price 与 maxPrice（maxPrice >= price）');
  }
  if (!config.workbook?.token?.trim() || /替换|example/i.test(config.workbook.token)) {
    issues.push('缺少有效的 workbook.token（飞书电子表格 Token）');
  }
  const catEntries = Object.entries(config.categories ?? {});
  if (!catEntries.length) {
    issues.push('categories 至少需要配置 1 个品类');
  }
  const activeEntries = catEntries.filter(([, value]) => value?.active !== false);
  if (!activeEntries.length) {
    issues.push('categories 至少需要 1 个 active !== false 的启用品类');
  }
  for (const [cat, item] of activeEntries) {
    if (!item?.sheetId?.trim() || /替换|xxxx/i.test(item.sheetId)) {
      issues.push(`品类「${cat}」缺少有效的飞书子表 sheetId`);
    }
    if (requireActiveTemplates) {
      if (!item?.creator?.trim() || !/^\d+$/.test(String(item?.creatorId ?? '').trim()) || !item?.space?.trim()) {
        issues.push(`品类「${cat}」缺少达人 creator、数字 creatorId 或浏览器 space`);
      }
      if (!/^\d+$/.test(String(item?.templateId ?? '').trim()) || !item?.templateName?.trim()) {
        issues.push(`品类「${cat}」缺少星图旧单模板 templateId 或 templateName`);
      }
    }
  }
  return issues;
}

export function escapeRegex(value) {
  return String(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

export function categoryPrefixPattern(categoriesList) {
  const valid = (categoriesList ?? []).map(item => String(item ?? '').trim()).filter(Boolean);
  if (!valid.length) return /^$/;
  return new RegExp(`^(?:${valid.map(escapeRegex).join('|')})[-‐‑–—]\\s*`);
}

function watchedBrandSignature(brandId = activeBrandId, paths = {}) {
  const clean = sanitizeBrandId(brandId);
  const localState = paths.localState ?? localStateLink;
  const globalState = paths.globalState ?? rootStateDirectory;
  const watched = [...brandConfigCandidates(clean, paths)];
  if (clean === defaultBrandId) {
    watched.push(join(localState, 'categories.json'), join(globalState, 'categories.json'));
  }
  return watched.map(filePath => {
    const info = statSync(filePath, { throwIfNoEntry: false });
    return `${filePath}:${info ? `${info.mtimeMs}:${info.size}` : 'missing'}`;
  }).join('|');
}

let cachedActiveConfig;
let cachedActiveSignature = '';
export function getBrandConfig() {
  const signature = watchedBrandSignature(activeBrandId);
  if (!cachedActiveConfig || signature !== cachedActiveSignature) {
    cachedActiveConfig = loadBrandConfig(activeBrandId);
    cachedActiveSignature = signature;
  }
  return cachedActiveConfig;
}

export function reloadBrandConfig() {
  cachedActiveConfig = loadBrandConfig(activeBrandId);
  cachedActiveSignature = watchedBrandSignature(activeBrandId);
  return cachedActiveConfig;
}
