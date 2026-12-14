import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { activeBrandId, activeStateDirectory, getBrandConfig, validateBrandConfig } from '../config/brand.mjs';
import { executable, resolveCommandInvocation, uploadDirectory } from '../config/machine.mjs';
import { activeSheets } from '../config/workbook.mjs';
import { readTriggerProtection } from '../registration.mjs';

export const nodeVersionOkay = (version = process.versions.node) => Number.parseInt(version, 10) >= 24;

export function runDoctor() {
  const brand = getBrandConfig();
  console.log(`当前品牌 ${activeBrandId}（${brand.brandName}）`);
  console.log(`状态目录 ${activeStateDirectory}`);
  if (brand.configPath) console.log(`品牌配置 ${brand.configPath}`);

  const nodeOkay = nodeVersionOkay();
  console.log(`node ${nodeOkay ? '可运行' : '未通过'}`);
  if (!nodeOkay) process.exitCode = 1;
  const commands = { python: ['--version'], ffmpeg: ['-version'], feishu: ['--version'],
    browser: ['skill'], scheduler: ['--help'] };
  for (const [name, args] of Object.entries(commands)) {
    const call = resolveCommandInvocation(executable(name), args);
    const result = spawnSync(call.file, call.args, {
      stdio: 'ignore', timeout: 10000, ...(call.shell ? { shell: true } : {}),
    });
    console.log(`${name} ${result.status === 0 ? '可运行' : '未通过'}`);
    if (result.status !== 0) process.exitCode = 1;
  }
  console.log(`原片暂存 ${uploadDirectory}`);
  const key = join(homedir(), '.config', 'redmagic', 'api_key');
  const hasKey = Boolean(process.env.REDMAGIC_API_KEY?.trim() || existsSync(key));
  console.log(`红魔方密钥入口 ${hasKey ? '已配置' : '待配置'}`);
  if (!hasKey) process.exitCode = 1;

  const checkTemplates = process.argv.includes('--strict') || process.argv.includes('--feishu');
  const brandIssues = validateBrandConfig(brand, { requireActiveTemplates: checkTemplates });
  if (brandIssues.length) {
    for (const issue of brandIssues) console.error(`品牌配置待补齐：${issue}`);
    process.exitCode = 1;
  } else {
    console.log(`品牌配置校验 通过（客户空间=${brand.customer.space}，启用品类=${Object.values(activeSheets).join('、')}）`);
  }

  if (process.argv.includes('--feishu')) {
    for (const [sheet, category] of Object.entries(activeSheets)) {
      try {
        if (!readTriggerProtection(sheet)) throw new Error('飞书回写条件检查未通过');
        console.log(`${category}（${sheet}）飞书读取和回写条件检查通过`);
      } catch (error) {
        console.error(`${category}（${sheet}）飞书检查失败 ${error.message}`);
        process.exitCode = 1;
      }
    }
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) runDoctor();
