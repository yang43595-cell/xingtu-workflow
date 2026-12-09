import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { defaultBrandId, extractBrandFromArgs, getBrandConfig, runtimeDirectoryForBrand, sanitizeBrandId } from '../config/brand.mjs';
import { runtimeDirectory, worker } from '../config/machine.mjs';

export function renderAutoloopRules({
  brandId = defaultBrandId,
  workerId = worker,
  channel = 'desktop',
  runtimeDir,
  nodePath = process.execPath,
  brandLabel,
} = {}) {
  const cleanBrand = sanitizeBrandId(brandId);
  const targetRuntimeDir = runtimeDir ?? runtimeDirectoryForBrand(runtimeDirectory, cleanBrand);
  if (!workerId || workerId === '目标电脑的-worker-id') throw new Error('请传入目标电脑的 worker ID');
  const template = JSON.parse(readFileSync(new URL('../sheet-trigger.rules.json', import.meta.url), 'utf8'));
  const isDefault = cleanBrand === defaultBrandId;
  const suffix = isDefault ? '' : `-${cleanBrand}`;
  const sourceName = `xingtu-sheet${suffix}`;
  const labelPrefix = isDefault ? '' : `[${brandLabel || cleanBrand}] `;

  if (!isDefault) {
    template.sources = {
      [sourceName]: { name: `${labelPrefix}飞书星图登记表` },
    };
  }

  const nextAgents = {};
  const agentIdMap = new Map();
  for (const [agentKey, agent] of Object.entries(template.agents)) {
    const newKey = `${agentKey}${suffix}`;
    agentIdMap.set(agentKey, newKey);
    const copy = structuredClone(agent);
    copy.worker = workerId;
    if (!isDefault) copy.name = `${labelPrefix}${copy.name}`;
    if (copy.use === 'command') {
      copy.command[0] = nodePath;
      if (!isDefault) copy.command.push('--brand', cleanBrand);
    }
    nextAgents[newKey] = copy;
  }
  template.agents = nextAgents;

  for (const rule of template.rules) {
    rule.cwd = resolve(targetRuntimeDir);
    rule.channels = [channel];
    rule.to = agentIdMap.get(rule.to) ?? rule.to;
    if (!isDefault) {
      if (rule.name === '响应飞书星图文件编辑') {
        rule.name = `响应飞书星图文件编辑-${cleanBrand}`;
      } else {
        rule.name = `${rule.name}-${cleanBrand}`;
      }
      if (rule.group) rule.group = `${labelPrefix}${rule.group}`;
      if (rule.when?.source === 'xingtu-sheet') rule.when.source = sourceName;
      if (rule.emits?.source === 'xingtu-sheet') rule.emits.source = sourceName;
    }
  }
  return template;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const { brandId, argv } = extractBrandFromArgs(process.argv.slice(2));
  const targetBrand = brandId ?? process.env.XINGTU_BRAND ?? defaultBrandId;
  let brandLabel;
  try { brandLabel = getBrandConfig().brandName; } catch {}
  const rendered = renderAutoloopRules({
    brandId: targetBrand,
    workerId: argv[0] ?? worker,
    channel: argv[1] ?? 'desktop',
    brandLabel,
  });
  console.log(JSON.stringify(rendered, null, 2));
}
