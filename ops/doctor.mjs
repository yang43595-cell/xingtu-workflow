import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { executable, uploadDirectory } from '../config/machine.mjs';
import { readTriggerProtection } from '../registration.mjs';
import { sheets } from '../config/workbook.mjs';

export const nodeVersionOkay = (version = process.versions.node) => Number.parseInt(version, 10) >= 24;

export function runDoctor() {
  const nodeOkay = nodeVersionOkay();
  console.log(`node ${nodeOkay ? '可运行' : '未通过'}`);
  if (!nodeOkay) process.exitCode = 1;
  const commands = { python: ['--version'], ffmpeg: ['-version'], feishu: ['--version'],
    browser: ['skill'], scheduler: ['--help'] };
  for (const [name, args] of Object.entries(commands)) {
    const result = spawnSync(executable(name), args, { stdio: 'ignore', timeout: 10000 });
    console.log(`${name} ${result.status === 0 ? '可运行' : '未通过'}`);
    if (result.status !== 0) process.exitCode = 1;
  }
  console.log(`原片暂存 ${uploadDirectory}`);
  const key = join(homedir(), '.config', 'redmagic', 'api_key');
  const hasKey = Boolean(process.env.REDMAGIC_API_KEY?.trim() || existsSync(key));
  console.log(`红魔方密钥入口 ${hasKey ? '已配置' : '待配置'}`);
  if (!hasKey) process.exitCode = 1;
  if (process.argv.includes('--feishu')) {
    for (const [category, sheet] of Object.entries(sheets).filter(([category]) => category !== '泥膜')) {
      try {
        if (!readTriggerProtection(sheet)) throw new Error('回写列编辑保护未通过');
        console.log(`${category} 飞书读取和列保护通过`);
      } catch (error) {
        console.error(`${category} 飞书检查失败 ${error.message}`);
        process.exitCode = 1;
      }
    }
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) runDoctor();
