import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { brandStateDirectory, defaultBrandId, extractBrandFromArgs, sanitizeBrandId } from '../config/brand.mjs';
import { stateDirectory } from '../config/machine.mjs';

const examplePath = fileURLToPath(new URL('../config/brands/brand.example.json', import.meta.url));

export function initBrandProfile(rawBrandId, {
  baseState = stateDirectory,
  force = false,
  brandName,
  categories,
} = {}) {
  const brandId = sanitizeBrandId(rawBrandId);
  if (brandId === defaultBrandId && !force) {
    throw new Error(`默认品牌「${defaultBrandId}」已内置，请传入新品牌标识（如 node ops/init-brand.mjs new-brand）`);
  }
  const configPath = join(baseState, 'brands', `${brandId}.json`);
  if (existsSync(configPath) && !force) {
    throw new Error(`品牌配置文件已存在：${configPath}（如需覆盖请传 --force）`);
  }
  const template = JSON.parse(readFileSync(examplePath, 'utf8'));
  template.brandId = brandId;
  if (brandName?.trim()) template.brandName = brandName.trim();
  if (Array.isArray(categories) && categories.length) {
    const sampleCat = Object.values(template.categories)[0];
    template.defaultCategory = categories[0];
    template.categories = Object.fromEntries(categories.map((cat, idx) => [cat, {
      ...structuredClone(sampleCat),
      active: true,
      space: `星图${brandName?.trim() || brandId}-${cat}达人`,
      profileName: `星图${brandName?.trim() || brandId}-${cat}达人`,
      templateName: `${cat}-预先在星图建好的一单标准招募模板完整名称`,
      sheetId: `替换为${cat}子表sheetId_${idx + 1}`,
    }]));
  }
  const isolatedStateDir = brandStateDirectory(baseState, brandId);
  mkdirSync(dirname(configPath), { recursive: true, mode: 0o700 });
  mkdirSync(isolatedStateDir, { recursive: true, mode: 0o700 });
  writeFileSync(configPath, JSON.stringify(template, null, 2) + '\n', { mode: 0o600 });
  return { brandId, configPath, stateDir: isolatedStateDir };
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  try {
    const { brandId: flagBrand, argv } = extractBrandFromArgs(process.argv.slice(2));
    const force = argv.includes('--force');
    const nameIdx = argv.indexOf('--name');
    const brandName = nameIdx >= 0 ? argv[nameIdx + 1] : undefined;
    const catIdx = argv.indexOf('--categories');
    const categories = catIdx >= 0 && argv[catIdx + 1]
      ? argv[catIdx + 1].split(',').map(s => s.trim()).filter(Boolean)
      : undefined;
    const positional = argv.filter((arg, idx) =>
      arg !== '--force' &&
      idx !== nameIdx && idx !== nameIdx + (nameIdx >= 0 ? 1 : -1) &&
      idx !== catIdx && idx !== catIdx + (catIdx >= 0 ? 1 : -1)
    );
    const targetBrand = flagBrand ?? positional[0];
    if (!targetBrand) {
      console.error('用法: node ops/init-brand.mjs <新品牌标识> [--name <品牌中文名>] [--categories 品类A,品类B] [--force]');
      process.exit(1);
    }
    const created = initBrandProfile(targetBrand, { force, brandName, categories });
    console.log([
      `已初始化品牌「${created.brandId}」隔离配置与账本目录：`,
      `  1. 品牌配置文件：${created.configPath}`,
      `  2. 独立状态账本：${created.stateDir}`,
      '',
      '下一步接入清单：',
      `  - 编辑 ${created.configPath} 填入新广告主主体名、账号 ID、Ego 空间名、千川账户列表、新飞书表格 Token 及各品类子表/达人/模板单信息`,
      `  - 运行体检核验：node ops/doctor.mjs --brand ${created.brandId} --feishu`,
      `  - 部署独立运行目录：node deploy-sheet-trigger.mjs --brand ${created.brandId}`,
      `  - 单次监听/运行：node sheet-trigger.mjs --brand ${created.brandId}`,
      `  - 生成独立常驻规则：node ops/render-rules.mjs --brand ${created.brandId}`,
    ].join('\n'));
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
